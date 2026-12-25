import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { supabase, supabaseAnonKey } from '../services/supabaseClient';
import { streamChatResponse } from '../services/aiProvider';
import { searchReddit, REDDIT_ENABLED } from '../services/redditScraper';
import { searchWikis } from '../services/wikiScraper';
import {
  lookupPrice, formatPriceContext, formatPriceMarkdown, resolvePriceQuery, looksLikePriceQuestion, extractPriceSubject,
} from '../services/priceScraper';
import {
  loadSpoilerPrefs, setSpoilerMode, setGameProgress, clearGameProgress, parseProgressArgs,
} from '../utils/spoilerPrefs';
import { pickMissablesGame, buildMissablesPrompt } from '../utils/missables';
import { track, setTrackingPaused } from '../utils/analytics';
import { withViewTransition } from '../utils/viewTransition';
import { createTextPacer } from '../utils/textPacer';
import { addIntel } from '../utils/sources';

// Two identical sends inside this window are a double Enter, not a question.
const DOUBLE_SUBMIT_MS = 3000;

// The browser-side lookups (Fandom, Reddit) are a bonus on top of the server's
// own research, so they get this long before the question goes out without
// them. They used to be waited for however long they took, with Stop unable to
// interrupt. Prices are the point of a price question, so they get longer.
const EXTRA_CONTEXT_MS = 1400;
const PRICE_CONTEXT_MS = 3500;

/** `p`, or null after `ms`, or an AbortError the moment Stop is pressed. */
function bounded(p, ms, signal) {
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(t); reject(new DOMException('Stopped', 'AbortError')); };
    const done = (v) => { clearTimeout(t); signal.removeEventListener('abort', onAbort); resolve(v); };
    const t = setTimeout(() => done(null), ms);
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(done, () => done(null));
  });
}

const DATA_URL_RX = /^data:([^;,]+);base64,(.+)$/s;
/** A question's screenshots, back in the shape the server takes them. */
const attachmentsOf = (msg) => (msg.images || []).flatMap((img) => {
  const m = DATA_URL_RX.exec(img.previewUrl || '');
  return m ? [{ mimeType: m[1], data: m[2] }] : [];
});

const LEGACY_ERROR_RX = /^(?:System Error: Unable to fetch protocol response\.|\*\*Network Error:\*\* Could not reach the API|\*\*Error:\*\* Failed to connect to Neural Net)/;
const isLegacyErrorText = (text) => LEGACY_ERROR_RX.test(String(text || ''));

export default function useChat(user) {
  const [messages, setMessages] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  // Live sources for the turn in progress, in the order they came back.
  const [intel, setIntel] = useState([]);
  const [priceActive, setPriceActive] = useState(false);
  // Retrieval progress for the current turn ('searching', 'scanning-sources',
  // 'reading-image', 'generating'...). null when idle or once tokens flow.
  const [streamStage, setStreamStage] = useState(null);

  // ─── Stealth (incognito) mode ──────────────────────────────────────────────
  // A throwaway conversation that leaves no trace: nothing is written to
  // chat_messages, the server skips player-memory writes and request tracing,
  // and the transcript is destroyed on exit. The persistent conversation is
  // held aside untouched and restored when stealth ends.
  const [stealthMode, setStealthMode] = useState(false);
  const [stealthMessages, setStealthMessages] = useState([]);
  // Set only by the /stealth command (never on load), so the shell knows to
  // play the going-dark / colour-returning sweep. `id` restarts it.
  const [stealthFx, setStealthFx] = useState(null);
  // Usage counts stop for as long as stealth is on.
  useEffect(() => {
    setTrackingPaused(stealthMode);
    return () => setTrackingPaused(false);
  }, [stealthMode]);
  const [priceData, setPriceData] = useState([]);
  // Bumped by every dismissal. A lookup that started before the card was put
  // away (a /clear while /price was still searching) must not reopen it.
  const priceSeq = useRef(0);
  // The slash command whose action is still running (/price searching
  // CheapShark), so the command bar can show that something is happening.
  const [commandPending, setCommandPending] = useState(null);

  // ─── Credit-saving refs ────────────────────────────────────────────────────
  const abortControllerRef = useRef(null);   // for Stop Response
  const lastMessageRef = useRef('');         // for the double-submit guard
  const lastSentAtRef = useRef(0);
  // Local message id → saved row id, so "Try again" can replace the saved
  // answer instead of leaving both in the history.
  const rowIds = useRef(new Map());

  // Depend on user?.id (stable string) instead of the user object reference.
  // Supabase rebuilds the user object on every TOKEN_REFRESHED event (which
  // fires whenever the tab regains focus); using `user` directly would refetch
  // history every tab switch. Using user.id only re-fires when the actual
  // logged-in user changes.
  const userId = user?.id || null;
  useEffect(() => {
    if (userId) {
      const fetchHistory = async () => {
        const { data, error } = await supabase
          .from('chat_messages')
          .select('*')
          .eq('user_id', userId)
          .order('created_at', { ascending: true });

        if (!error && data) {
          // Older versions saved their error replies into history; they're
          // not part of anyone's conversation, so don't bring them back.
          for (const row of data) if (row.id != null) rowIds.current.set(row.id, row.id);
          setMessages(data.filter(msg => !isLegacyErrorText(msg.text)).map(msg => ({
            id: msg.id || Date.now().toString(),
            text: msg.text,
            sender: msg.sender,
            images: msg.images || []
          })));
        }
      };
      setIsLoading(true);
      fetchHistory().finally(() => setIsLoading(false));
    } else {
      setMessages([]);
    }
  }, [userId]);

  /**
   * Put away the docked price card. It belongs to the price lookup that
   * opened it, so it goes when the player closes it, sends anything else
   * (a question or another command), clears the chat, or enters or leaves
   * stealth. It used to outlive all of those but a normal question, and sat
   * over the empty state after /clear.
   */
  const dismissPrice = useCallback(() => {
    priceSeq.current += 1;
    setPriceActive(false);
    setPriceData([]);
  }, []);

  /** Stop the in-flight AI request immediately. */
  const cancelRequest = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsLoading(false);
    setIntel([]);
    setStreamStage(null);
    // Also stops a price lookup still running for this turn from opening
    // the card after the player has stopped it.
    dismissPrice();
  }, [dismissPrice]);

  const clearChat = useCallback(async () => {
    // An answer still on its way would land in the chat just cleared.
    cancelRequest();
    setMessages([]);
    if (user) {
      // Use Supabase JS client directly — user is authenticated so their JWT
      // is valid. If RLS still blocks, fall back to raw REST with anon key.
      const { error } = await supabase
        .from('chat_messages')
        .delete()
        .eq('user_id', user.id);

      if (error) {
        console.warn('Supabase JS delete blocked, trying raw REST...', error.message);
        // Raw REST fallback with explicit anon key (bypasses JWT reuse issue)
        const url = `${import.meta.env.VITE_SUPABASE_URL}/rest/v1/chat_messages?user_id=eq.${user.id}`;
        await fetch(url, {
          method: 'DELETE',
          headers: {
            'apikey': supabaseAnonKey,
            'Authorization': `Bearer ${supabaseAnonKey}`,
            'Content-Type': 'application/json',
          },
        });
      }
    }
  }, [user, cancelRequest]);

  // /discover folds together what used to be three separate commands
  // (/tip, /redpill, /lore) — each was "fetch a random nugget from Reddit,
  // fall back to a curated bank", differing only in subreddits/theming, and
  // splitting them across the help menu didn't earn its keep. runRedpill and
  // runLore hold those two bodies verbatim; /discover's own action (below)
  // holds the former /tip body directly and dispatches to these two.
  const runRedpill = async () => {
    // ── Try live Reddit scrape from gaming-secrets/details subs ───────
    // Only while Reddit answers at all (see REDDIT_ENABLED): otherwise this
    // was a guaranteed 403 plus up to 2.5s of waiting on 60% of calls.
    if (REDDIT_ENABLED && Math.random() < 0.6) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        // r/GamingDetails is the gold standard for "I just noticed..." facts
        const subs = ['GamingDetails', 'gaming', 'truegaming'];
        const sub = subs[Math.floor(Math.random() * subs.length)];
        const url = `/api/reddit/r/${sub}/top.json?t=month&limit=40`;
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(t);
        if (res.ok) {
          const data = await res.json();
          const posts = (data?.data?.children || [])
            .map(p => p?.data)
            .filter(p =>
              p && !p.stickied && !p.over_18 &&
              p.score > 200 &&
              // Prefer "TIL", "Did you know", "I just noticed", "Hidden", "Secret", "Easter egg"
              (sub === 'GamingDetails' ||
               /\b(til|did you know|i just noticed|hidden|secret|easter egg|fun fact|never knew|unused|cut content)\b/i.test(p.title)) &&
              ((p.selftext && p.selftext.length > 60) || p.title.length > 60)
            );
          if (posts.length > 0) {
            const pick = posts[Math.floor(Math.random() * posts.length)];
            const title = (pick.title || '')
              .replace(/^\[(?:til|fact|secret|detail)\][\s:]*/i, '')
              .trim();
            let body = (pick.selftext || '').trim();
            body = body
              .replace(/&amp;#x200B;/g, '')
              .replace(/&amp;/g, '&')
              .replace(/&#x200B;/g, '')
              .replace(/\n{3,}/g, '\n\n')
              .slice(0, 700);
            return {
              text: `## Truth Unlocked — fresh from the gaming detective community\n\n**${title}**\n\n${body || '*(thread is mostly visual — check the source for the full detail)*'}${body.length === 700 ? '…' : ''}\n\n*— uncovered by r/${pick.subreddit} (${pick.score.toLocaleString()} ↑)*`,
              images: [],
              isCommand: true,
            };
          }
        }
      } catch { /* silent fallback */ }
    }

    // ── Curated industry secrets (~55 entries) ─────────────────────────
    const REDPILLS = [
      // Iconic accidents / origins
      '**Minecraft\'s** iconic creeper was a **coding accident.** Notch mixed up width and height values for the pig model. The rest is history.',
      '**Pac-Man\'s** kill screen at level 256 is caused by an **8-bit integer overflow** — the game never expected you to get that far.',
      'The **Konami Code** was created by Kazuhisa Hashimoto in 1986 because he found Gradius too hard while testing it. He forgot to remove the cheat before shipping.',
      '**Halo\'s** sniper-rifle scope sound was created by **dropping a wrench into a steel pipe.** Bungie\'s sound designer made the pipe in his garage.',
      '**Doom\'s** original music was almost entirely **soundalikes of Metallica and Slayer tracks** — Bobby Prince got within copyright-suit distance and id Software just shipped it anyway.',
      '**Half-Life 2\'s** Combine Soldier voice was made by recording a real person and then **playing it backwards through a vocoder twice.**',

      // Hidden mechanics
      '**Left 4 Dead\'s** AI Director monitors your stress level in real-time and spawns enemies dynamically — quiet stretches mean a horde is being prepared.',
      '**Resident Evil 4\'s** difficulty silently scales DOWN if you die too often. There\'s a hidden stat called the "Game Tension" meter.',
      '**Skyrim\'s** Falmer language is a complete cipher of English — every line of "Falmer text" is a real English word with a substitution alphabet.',
      'In **Dark Souls**, the NPCs that go insane are showing you the canonical fate of every player who gives up and never returns.',
      '**Bioshock\'s** "Would you kindly?" mind-control trigger was foreshadowed in the box art if you knew where to look — Andrew Ryan\'s slogan is visible in tiny text.',
      '**Sekiro** internally tracks how many times you\'ve died and makes very specific NPCs comment on it — the more deaths, the more lore drops.',
      'In **Skyrim**, NPCs have a hidden "disposition" stat. **Saying "I don\'t know you" enough times can make a guard forget your bounty.**',
      '**The Witcher 3\'s** Geralt has a hidden idle animation — if you stand still for 10 minutes in Novigrad, he\'ll start playing Gwent against himself in his head.',

      // Easter eggs / unsolved mysteries
      '**GTA San Andreas** has a ghost car on Mount Chiliad that rolls down the hill with no driver. **Still unexplained 20 years later.**',
      '**GTA V\'s** Mount Chiliad mystery was officially confirmed by Rockstar to have a solution — but as of today, **the community has not fully cracked it.**',
      'The **Mantis-thing** in **Doom** had a hidden room with the developer\'s heads on pikes — accessing it required a noclip code that wasn\'t in any manual.',
      '**Diablo 2** has a "Cow Level" because in Diablo 1, players found a cow they couldn\'t kill. The cow level was the dev team\'s revenge joke.',
      '**Fallout 4** has a unique NPC named "Dogmeat" — but in the game files, **his real name is "Mutt."** Bethesda never updated the asset name.',

      // Industry / dev decisions
      'The **"Aerith Dies"** twist in FF7 was so spoiler-sensitive that **developers internally faked the script** to mislead leakers.',
      '**Mass Effect 3\'s** original ending was leaked 6 months early — Bioware rewrote the entire third act in a panic, which is why fans hated the result.',
      '**Cyberpunk 2077\'s** infamous launch had over **9 million pre-orders** based on its E3 trailers — most of which were pre-rendered cinematics, not gameplay.',
      'The **No Man\'s Sky** marketing scandal led to the developers receiving **death threats** for 2 years. Sean Murray didn\'t tweet for 18 months.',
      '**Among Us** existed for 2 years with virtually zero players. **A single Twitch streamer (sodapoppin)** caused its viral explosion in 2020.',
      '**Elden Ring** was originally pitched to George R.R. Martin as a side project to take a break from writing Winds of Winter. **He still hasn\'t finished Winds of Winter.**',
      '**Persona 5** took 6 years to release in the West because of a single Japanese voice actor who wouldn\'t sign the localization rights — Atlus had to recast around him.',

      // Cut content / unused assets
      '**Pokémon Red/Blue** was meant to have **a 152nd Pokémon** called Mew. It was added in the last week of development as an inside joke — and accidentally left in 11 game cartridges.',
      '**Halo 2** had its third act cut entirely 4 months before launch. The "ending" you played was originally **the cliffhanger of Act 2.**',
      '**Dark Souls 1** has unused boss-arena geometry beneath Lordran for a boss called "The Stray Demon Twin" — never implemented.',
      '**Goldeneye 007** has full mocap animations for **Roger Moore, Sean Connery, and Timothy Dalton** as Bond — Rare hoped to license their likenesses, but failed.',

      // Speedrun science
      '**Super Mario 64\'s** "A Press Counting" community spent 13 years to determine if a single jump in Tick Tock Clock could be saved. **The answer required cosmic ray physics.**',
      '**Pokémon Red\'s** speedrun world record exploits an **arbitrary code execution glitch** that lets the runner write directly to RAM mid-gameplay using only the in-game item menu.',
      '**Ocarina of Time\'s** Any% speedrun is **under 4 minutes** because of a glitch that lets Link teleport directly to Ganon\'s castle by getting hit by a deku scrub at frame-perfect timing.',

      // Cultural impact
      'The **Elder Scrolls: Daggerfall** map is **larger than Great Britain.** Most of it is procedurally generated wilderness — most players never saw 99% of the world.',
      'World of Warcraft\'s **"Corrupted Blood Plague" of 2005** was used by epidemiologists as a real model for COVID-19 spread patterns.',
      '**EVE Online\'s** "Bloodbath of B-R5RB" battle in 2014 had **$330,000 USD worth of in-game ships destroyed** in a single 21-hour fight.',

      // Tech / engine secrets
      '**The Sims** plumbob (the green diamond) is technically **the Sim\'s soul** in the game\'s code — without it, the Sim has no AI behavior tree.',
      '**Skyrim** runs on the same engine as **Morrowind (2002)** with patches — the "Creation Engine" name is a marketing rebrand of Gamebryo.',
      '**Half-Life: Alyx** has a hidden physics interaction where you can pick up a magnetic crowbar and stick it to metal surfaces — **a 17-year-old reference to Gordon Freeman\'s weapon.**',

      // Modding lore
      'The **DOTA** mod for Warcraft 3 made Blizzard so much money that they sold the Warcraft 3 Reforged remake **specifically to keep DOTA players on Battle.net.** Reforged failed.',
      '**Counter-Strike** was a **Half-Life mod** before Valve hired the modders and bought the rights for $300,000. Today CS2 generates ~$1B/year.',
      'The **PUBG** developer Brendan Greene started by modding **Arma 3 for a battle-royale gametype.** He named the mode "PlayerUnknown\'s Battle Royale" — his Arma username became the company name.',

      // Weird historical
      '**Tetris** was developed in the Soviet Union, and for years **its profits went directly to the USSR government.** It was the first game to legally cross the Iron Curtain.',
      '**Final Fantasy 1** was named "Final" because Square thought the company was going **bankrupt** and this would be their last game.',
      '**Hideo Kojima** was forced out of Konami in 2015. To this day, his name is being **manually scrubbed** from every Metal Gear product page on Konami\'s website.',
      '**Atari** buried millions of unsold E.T. cartridges in a New Mexico landfill in 1983. **Archaeologists excavated them in 2014.** Some sold for $1,500 each on eBay.',

      // Modern dev secrets
      '**Bethesda** uses an internal tool called **"Creation Kit Pro"** that has **20+ years of legacy code** — every modder uses a stripped-down version that\'s missing half the features.',
      '**Riot Games** has a hidden internal "smurf detection" system that **silently shadow-bans accounts** by matching behavioral fingerprints (mouse movement, click cadence) across logins.',
      '**Activision Blizzard** has a patent on **matchmaking that intentionally pairs you with players who own skins you don\'t**, to encourage purchases. Multiple games in their catalog use it.',
      '**Steam reviews** below 100 are weighted differently than reviews above 100 — so a 50-review game with 90% positive can rank LOWER than a 1000-review game with 80% positive.',

      // Speedrunning / glitches
      '**OutOfBounds (OOB)** speedruns sometimes load **dev rooms** — Halo 3\'s "Test Room A" contains a giant cube of every weapon in the game stacked in a single pile.',
      '**Banjo-Kazooie\'s** unfinished sequel "Stop \'N\' Swop" feature was supposed to **transfer items between cartridges** through a hardware exploit. Nintendo killed it before launch.',
      'The **Crash Bandicoot** team famously had to bribe Naughty Dog\'s engineers with **espresso machines** to convince them to optimize the PS1 RAM swap routine that made the game possible.',

      // Indie miracles
      '**Stardew Valley** was made by **one person (Eric Barone) over 5 years.** He made every pixel, every line of code, every song, every dialog. He still solo-patches it as of 2025.',
      '**Hollow Knight** Team Cherry was **3 people in a small Australian studio.** Silksong has been "almost done" for 6+ years.',
      '**Undertale** was made by **Toby Fox alone** in GameMaker over 3 years. He used Earthbound\'s dev tools as a reference because he couldn\'t afford other engines.',
    ];

    return {
      text: `## Truth Unlocked\n\n${REDPILLS[Math.floor(Math.random() * REDPILLS.length)]}`,
      images: [],
      isCommand: true,
    };
  };

  const runLore = async () => {
    // ── Try live Reddit scrape from lore + theory subreddits ──────────
    if (REDDIT_ENABLED && Math.random() < 0.6) {
      try {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 2500);
        // Cycle across general theory subs + iconic-game-specific lore subs
        const subs = [
          'FanTheories',
          'GameTheorists',
          'gamelore',
          'Eldenring',
          'darksouls',
          'HollowKnight',
          'truezelda',
          'FFXIV',
          'GenshinImpact',
          'Bloodborne',
        ];
        const sub = subs[Math.floor(Math.random() * subs.length)];
        const url = `/api/reddit/r/${sub}/top.json?t=month&limit=40`;
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(t);
        if (res.ok) {
          const data = await res.json();
          const posts = (data?.data?.children || [])
            .map(p => p?.data)
            .filter(p =>
              p && !p.stickied && !p.over_18 &&
              p.score > 100 &&
              // Prefer lore/theory keywords; lore-specific subs are pre-filtered by topic
              (/(lore|theory|theories|story|origin|connection|symbolism|mythology|backstory|canon|timeline|ending explained|secret|hidden meaning)/i.test(p.title) ||
               ['gamelore', 'FanTheories', 'GameTheorists', 'truezelda'].includes(sub)) &&
              p.selftext && p.selftext.length > 200 && p.selftext.length < 2000
            );
          if (posts.length > 0) {
            const pick = posts[Math.floor(Math.random() * posts.length)];
            const title = (pick.title || '')
              .replace(/^\[(?:lore|theory|spoilers?)\][\s:]*/i, '')
              .trim();
            let body = (pick.selftext || '').trim();
            body = body
              .replace(/&amp;#x200B;/g, '')
              .replace(/&amp;/g, '&')
              .replace(/&#x200B;/g, '')
              .replace(/\n{3,}/g, '\n\n')
              .slice(0, 900);
            return {
              text: `## Lore Drop — fresh community theory\n\n**${title}**\n\n${body}${body.length === 900 ? '…' : ''}\n\n*— theorized in r/${pick.subreddit} (${pick.score.toLocaleString()} ↑)*\n\n*Community theory — treat as "fan canon" unless confirmed by the developer.*`,
              images: [],
              isCommand: true,
            };
          }
        }
      } catch { /* silent fallback */ }
    }

    // ── Curated lore drops (~30 deep cuts across genres) ──────────────
    const LORE = [
      // Souls / Fromsoft
      `**Dark Souls Lore:** The entire Age of Fire is a lie. Gwyn, the "god" you avenge throughout the trilogy, sacrificed his own humanity to link the First Flame and *condemned all life to an eternal cycle of burning and dying* just to delay the inevitable Age of Dark. You are not a hero. You are a battery.`,
      `**Bloodborne Lore:** The "blood" everyone in Yharnam is addicted to isn't medicine — it's **Old Blood**, the ichor of an Eldritch alien being trapped beneath the Healing Church. Every healer in town is unknowingly ritualistically feeding their patients pieces of a god.`,
      `**Sekiro Lore:** Wolf isn't loyal to Kuro because of duty — he's loyal because **Kuro saved his life as a child** by sharing the Dragon's Heritage. Every "death" Wolf experiences is technically Kuro dying with him.`,
      `**Elden Ring Lore:** The "Elden Ring" is just *a really good rune.* Queen Marika shattered it not by accident but deliberately — she wanted to break the Golden Order system her husband Godfrey built, because she had watched it destroy everyone she loved. Every boss you kill was once someone she cared about.`,
      `**Demon's Souls Lore:** The Old One was never the villain. It was a **storage system** for human despair, intentionally created by the Nexus to keep the world stable. The Maiden in Black guides you to "free" it, but freeing it brings the Age of Fog — i.e., death of consciousness.`,

      // Zelda
      `**Zelda Lore:** There are three parallel timelines, two caused by Link's victory and one by his **defeat**. The entire Legend of Zelda franchise canonically acknowledges a timeline where the Hero of Time was **killed by Ganon** during Ocarina of Time. Most classic Zelda games take place in the aftermath of Link losing.`,
      `**Majora's Mask Lore:** The Skull Kid isn't possessed by the mask — **Skull Kid is one of the Lost Children of the Lost Woods.** Specifically, he's a Kokiri who left the forest, which canonically turns Kokiri into Stalkids. The mask just amplified his existing trauma.`,
      `**Tears of the Kingdom Lore:** The Zonai aren't a "lost civilization." They're **Sheikah refugees from the Era of the Calamity** who used the depths to hide for 10,000 years. The "ancient" tech and the modern Sheikah tech are the same lineage, just split by time.`,

      // Indie greats
      `**Hollow Knight Lore:** The Pale King didn't create the infection seal out of compassion — he did it to **save his kingdom's economic model**. The bugs of Hallownest ran entirely on SOUL energy. A world without minds meant no soul, no kingdom, no legacy. The Hollow Knight is not a savior. It's a business decision.`,
      `**Hades Lore:** Zagreus's escape attempts aren't him fighting his father — they're a **family therapy ritual.** Every god in the pantheon is using Zag's escape to communicate with each other after centuries of silence. The dynamic at Olympus is entirely his fault.`,
      `**Undertale Lore:** Sans isn't lazy — he's **mathematically certain you'll reset the timeline.** The sweat in his judgement-hall sprite is implied to be lifeforce burning. The "you've been here before" lines are quantum awareness, not metaphor.`,
      `**Celeste Lore:** Madeline isn't climbing a mountain. **The mountain is the inside of her own mind during a panic attack**, and "Badeline" is her depression. Reaching the summit and reconciling with her isn't "winning" — it's accepting that depression is part of you.`,
      `**Outer Wilds Lore:** The 22-minute time loop isn't a sci-fi puzzle gimmick. It's **a meditation on knowing the universe will end.** Once you "complete" the game, the loop ends — and what waits for you is one of gaming's most beautiful explorations of acceptance.`,
      `**Disco Elysium Lore:** Detective Du Bois is so broken because he **deleted his own personality with alcohol on purpose** to forget his ex-fiancée. Every skill voice in his head is a fragment of the man he chose to erase.`,

      // Classic AAA
      `**Minecraft Lore:** The Endermen are **corrupted Endermen.** The original humans of Minecraft, known as the "Ancient Builders", built the End Portals to escape an ancient plague. Some escaped. Some stayed and built the Nether. The ones who entered the End were slowly consumed by it and became the Endermen — still clutching blocks, still building, forever lost.`,
      `**Skyrim Lore:** The dragons aren't "returning" — they were never gone. The Dragon Cult **trapped Alduin in time** with the Elder Scroll, but every dragon Alduin resurrects in Skyrim is a dragon that the Greybeards **had to spare** because killing one would unmake history. Paarthurnax is alive because killing him erases the Greybeards.`,
      `**Mass Effect Lore:** The Reapers aren't a single hostile race. **They are the AI-uplifted memories of every advanced civilization that came before.** Each Reaper is a new "harvested" species turned into the next Reaper. The Catalyst's "solution" is to kill organics before they create AI that wipes them out — by becoming the AI that wipes them out first.`,
      `**Half-Life Lore:** The G-Man isn't an alien or a government. **He's the player.** Multiple developer comments imply he's an interdimensional entity who curates universes by occasionally yanking Gordon Freeman in and out of stasis. Every cutscene where he speaks is technically him speaking to *you*.`,
      `**Bioshock Lore:** Atlas isn't a freedom fighter. He's **Frank Fontaine** — Andrew Ryan's business rival — who used the trigger phrase "Would you kindly?" to compel Jack into killing Ryan. The entire game is a 30-year-long con. The protagonist is the weapon.`,
      `**Witcher 3 Lore:** Ciri isn't just an Elder Blood carrier — she's **the only being who can travel between dimensions on foot**. Geralt's fight against the Wild Hunt is a fight against **interdimensional refugees from a world the White Frost already ate.**`,

      // Franchise deep cuts
      `**Final Fantasy 7 Lore:** Sephiroth's mother is technically **an alien named Jenova** that Shinra dug out of a 2,000-year-old crater. Sephiroth never found out his "real" mother was Lucrecia — a human Shinra scientist. Every character's tragedy in FF7 traces back to Shinra digging up something they shouldn't have.`,
      `**Persona 5 Lore:** The "Phantom Thieves" are technically **Jungian Shadow projections.** The Metaverse is the collective unconscious. Each Palace boss isn't really their target — it's the *worst version of themselves* the target lets exist. The thieves are stealing distorted self-perception, not literal hearts.`,
      `**Pokémon Lore:** Cubone wears the skull of its dead mother. **Marowak in Pokémon Red is canonically the ghost of a Cubone's mother killed by Team Rocket** in the Pokémon Tower. The Cubone wandering Lavender Town is its orphaned child. Game Freak put this in a children's game in 1996.`,
      `**Kingdom Hearts Lore:** The convoluted timeline is intentional. **Tetsuya Nomura confirmed the lore is impossible to follow** because Sora's identity is meant to feel disjointed, mirroring the game's themes of fragmented memory and identity.`,

      // Modern indie / live service
      `**Genshin Impact Lore:** The "Traveler" is **not human.** Aether and Lumine are technically a species called "Descenders" who traverse universes. The Sustainer of Heavenly Principles imprisoned them for being a threat to the world's narrative — your sibling chose to join the Abyss because they realized **Teyvat is a prison.**`,
      `**Honkai Star Rail Lore:** The "Aeons" aren't gods — they're **mortals who consumed a Path concept.** Each Aeon was once a person who fully embodied a single philosophical concept (Destruction, Preservation, etc.) and ascended. They're cosmic horror dressed in pretty UI.`,
      `**Wuthering Waves Lore:** The "Lament" wasn't a single event — it was **multiple recursive realities collapsing into each other.** Every Resonator who survived has memories from a dead timeline, which is why some have abilities they "shouldn't" have learned.`,

      // Cult classics
      `**Silent Hill 2 Lore:** James Sunderland didn't get a letter from his dead wife. **He killed her.** The entire town manifests his guilt and grief. Pyramid Head is his self-imposed executioner. Every monster is a fragment of his suppressed memory of the murder.`,
      `**Resident Evil 4 Lore:** Las Plagas isn't an infection — it's **a 600-year-old parasitic ecosystem.** The Salazar family discovered it underground, used it for power, and Saddler weaponized it. Leon's mission "rescue the President's daughter" is incidental to the parasites being a global apocalypse waiting to happen.`,
      `**Metal Gear Solid 2 Lore:** Raiden isn't a soldier — he's **a deliberately constructed personality** built by the Patriots to test whether they could mass-produce loyal "Snake-tier" assets. The entire game is a simulation Kojima built to test if YOU, the player, would notice you weren't playing as Snake.`,
      `**Death Stranding Lore:** The "Death Stranding" is **the boundary between life and afterlife dissolving.** BB units are babies in a coma between worlds — they can perceive BTs because they're technically half-dead themselves. Sam isn't delivering packages; he's reconnecting **the literal grid that holds reality together.**`,
      `**Control Lore:** The "Hiss" isn't an entity — it's **a memetic incantation that rewrites consciousness through repetition.** Every infected agent is repeating it because hearing it once embeds the loop in their brain. Jesse Faden survives because she has a "counter-mantra" from her time with Polaris.`,
    ];

    return {
      text: `## Lore Drop Incoming...\n\n${LORE[Math.floor(Math.random() * LORE.length)]}`,
      images: [],
      isCommand: true,
    };
  };

  // ─── Slash Command Definitions ─────────────────────────────────────────────
  // Each command: { trigger, description, emoji, action }
  const SLASH_COMMANDS = useMemo(() => [
    {
      trigger: '/clear',
      description: 'Wipe your entire chat history',
      emoji: '🗑️',
      action: async () => {
        await clearChat();
        return null; // null = no AI response triggered
      },
    },
    {
      trigger: '/stealth',
      description: 'Toggle incognito mode — nothing is saved',
      emoji: '🥷',
      action: async () => {
        // The mode flip runs inside a view transition (the screen drains to
        // monochrome, or the colour comes back), which may apply it a frame
        // later. Only the flip goes in there: the confirmation below is
        // appended by the caller straight away, so anything that clears the
        // transcript it lands in must happen first, synchronously.
        if (stealthMode) {
          // Leaving: destroy the throwaway transcript. The persistent
          // conversation was never touched, so it simply becomes visible again.
          withViewTransition('stealth-off', () => {
            setStealthMessages([]);
            setStealthMode(false);
            setStealthFx({ dir: 'off', id: Date.now() });
          });
          return {
            text: `## Stealth off\n\nThat conversation is gone — it was never written anywhere. Your normal chat is back.`,
            images: [],
            isCommand: true,
          };
        }
        setStealthMessages([]);
        withViewTransition('stealth-on', () => {
          setStealthMode(true);
          setStealthFx({ dir: 'on', id: Date.now() });
        });
        return {
          text: `## Off the record\n\nA throwaway conversation. While it's on:\n\n- **Nothing is saved** — no chat history, not even for signed-in accounts\n- **Nothing is learned** — your player profile won't be read or updated\n- **Nothing is logged** — no request tracing, no game-art lookups\n- **Your normal chat is untouched** and waiting when you're done\n\nLeaving destroys this transcript for good. Run \`/stealth\` again, or press **Leave**.\n\n*Rate limits still apply — that's abuse protection, not tracking.*`,
          images: [],
          isCommand: true,
        };
      },
    },
    {
      trigger: '/help',
      description: 'List all available commands',
      emoji: '📖',
      action: async () => ({
        text: `## Commands\n\n| Command | Description |\n|---------|-------------|\n| \`/clear\` | Wipe your entire chat history |\n| \`/stealth\` | Incognito mode — nothing saved, nothing learned |\n| \`/help\` | Show this command list |\n| \`/discover\` | Random gaming tip, secret, or lore drop (live + curated) |\n| \`/spoilers on\` · \`/spoilers off\` | Spoiler Shield — hides story reveals past where you are |\n| \`/progress <game> : <where>\` | Tell me where you are in a game |\n| \`/missables [game]\` | What you can still permanently miss from where you are — spoiler-safe |\n| \`/price <game>\` | Live prices across PC stores — understands \`gta 5\`, \`bg3\`, \`ff7 remake\` |\n| \`/konami\` | Unlock the legendary Konami Easter Egg |`,
        images: [],
        isCommand: true,
      }),
    },
    {
      trigger: '/spoilers',
      description: 'Spoiler Shield on or off (e.g. /spoilers off)',
      emoji: '🛡️',
      action: async (args) => {
        const arg = (args || '').trim().toLowerCase();
        if (arg === 'on' || arg === 'off') {
          const saved = setSpoilerMode(arg === 'on' ? 'shield' : 'off');
          return {
            text: !saved
              ? '## Spoiler Shield\n\nI couldn\'t save that setting in this browser (storage is blocked). The shield stays **on**.'
              : arg === 'on'
                ? '## Spoiler Shield: ON\n\nI\'ll keep story reveals hidden. Tell me where you are in a game (*"I just beat Margit"*) and nothing past that point will show unless you click to reveal it.'
                : '## Spoiler Shield: OFF\n\nFull answers from now on, reveals included. Say *"no spoilers"* in any message to shield just that one, or `/spoilers on` to turn it back on.',
            images: [],
            isCommand: true,
          };
        }
        const prefs = loadSpoilerPrefs();
        return {
          text: `## Spoiler Shield: ${prefs.mode === 'off' ? 'OFF' : 'ON'}\n\n` +
            'The shield answers everything up to where you are and hides anything past it behind click-to-reveal bars.\n\n' +
            '- `/spoilers on` · `/spoilers off`\n' +
            '- `/progress` — see or set where you are in each game\n' +
            '- Or just say it: *"I\'m on chapter 4"*, *"I just beat Margit"* — I\'ll remember.',
          images: [],
          isCommand: true,
        };
      },
    },
    {
      trigger: '/progress',
      description: 'Where you are in a game (e.g. /progress elden ring : beat Margit)',
      emoji: '📍',
      action: async (args) => {
        const raw = (args || '').trim();
        if (raw.toLowerCase() === 'clear') {
          clearGameProgress();
          return { text: '## Progress cleared\n\nI\'ve forgotten where you were in every game.', images: [], isCommand: true };
        }
        const parsed = parseProgressArgs(raw);
        if (parsed && parsed.where.toLowerCase() === 'clear') {
          clearGameProgress(parsed.game);
          return { text: `## Progress cleared\n\nI've forgotten where you were in **${parsed.game}**.`, images: [], isCommand: true };
        }
        if (parsed) {
          const saved = setGameProgress(parsed.game, parsed.where);
          return {
            text: saved
              ? `## Got it\n\n**${parsed.game}** — up to: **${parsed.where}**. I'll keep everything past that hidden.`
              : '## Couldn\'t save that\n\nThis browser is blocking storage, so I can\'t remember it between messages. Mention where you are in your question instead.',
            images: [],
            isCommand: true,
          };
        }
        const { progress } = loadSpoilerPrefs();
        const rows = Object.entries(progress);
        return {
          text: '## Where you are\n\n' +
            (rows.length
              ? rows.map(([g, w]) => `- **${g.replace(/\b[a-z]/g, c => c.toUpperCase())}** — ${w}`).join('\n') + '\n\n'
              : 'Nothing saved yet.\n\n') +
            '**Set it:** `/progress elden ring : beat Margit`\n\n' +
            '**Clear one:** `/progress elden ring : clear` · **Clear all:** `/progress clear`\n\n' +
            '*Stored only in this browser.*',
          images: [],
          isCommand: true,
        };
      },
    },
    {
      trigger: '/missables',
      description: 'What you can still permanently miss from where you are — spoiler-safe',
      emoji: '🧭',
      action: async (args) => {
        const { game, where } = pickMissablesGame(args, loadSpoilerPrefs().progress);
        if (!game) {
          return {
            text: '## Missables\n\nTell me which game: `/missables elden ring`.\n\n'
              + 'It works best once I know where you are — set it with `/progress elden ring : just beat Margit` '
              + 'and the list starts from there, with nothing past that point spoiled.',
            images: [],
            isCommand: true,
          };
        }
        // Not answered locally: this becomes a normal question to the model,
        // shown in the transcript as the command the player typed.
        track('missables', { withProgress: !!where });
        return { prompt: buildMissablesPrompt(game, where) };
      },
    },
    {
      trigger: '/price',
      description: 'Live multi-store price check — understands abbreviations (e.g. /price gta 5, /price bg3)',
      emoji: '💰',
      action: async (args) => {
        const typed = (args || '').trim();
        if (!typed) {
          return {
            text: `## Price check\n\n**Usage:** \`/price <game name>\`\n\n**Examples:**\n- \`/price gta 5\` → understood as **Grand Theft Auto V**\n- \`/price elden ring nightreign\` (a specific edition, not the base game)\n- \`/price bg3\` → **Baldur's Gate 3**\n- \`/price ff7 remake\`\n\nAbbreviations, roman numerals and common nicknames are recognised. Pulls live prices from **20+ stores** (Steam, GOG, Humble, Fanatical, Epic, etc.) via CheapShark.`,
            images: [],
            isCommand: true,
          };
        }

        // Resolve nicknames/abbreviations to the title the storefront lists
        // it under BEFORE searching, so "/price gta 5" actually searches for
        // "Grand Theft Auto V" instead of the literal three characters "gta"
        // CheapShark's own fuzzy match can't expand. `alias` (when set) is
        // what we understood the request as — shown back so the user can
        // tell we picked the right game/edition.
        const { query, alias } = resolvePriceQuery(typed);
        if (!query) {
          return {
            text: `## Price check\n\nCouldn't find a game title in "${typed}" — try \`/price <game name>\`.`,
            images: [],
            isCommand: true,
          };
        }

        // One lookup feeds both the docked card and the reply. Inside it,
        // exact=1 goes first and fuzzy fallbacks are scored, so "minecraft"
        // doesn't land on Minecraft Legends. `unreachable` keeps a dropped
        // connection from reading as "that game isn't tracked here".
        const seq = priceSeq.current;
        const { game, unreachable } = await lookupPrice(query);
        const shownAs = alias || typed;

        if (unreachable) {
          return {
            text: `## Couldn't reach the price service\n\nNo prices for **${shownAs}** right now. This is usually a dropped connection, so try \`/price ${typed}\` again in a few seconds.`,
            images: [],
            isCommand: true,
          };
        }

        if (!game) {
          return {
            text: `## No prices for ${shownAs}\n\nCheapShark has no current deals for "${shownAs}"${alias && alias !== typed ? ` (read from "${typed}")` : ''}. Usually that means one of these:\n\n- The name doesn't match the store listing. Try the exact title.\n- It's free to play (Valorant, Fortnite, League), so there's no price to track.\n- It's mobile or console only. CheapShark covers PC stores.\n- It was delisted.\n\nYou can also search [cheapshark.com](https://www.cheapshark.com/) directly.`,
            images: [],
            isCommand: true,
          };
        }

        if (seq === priceSeq.current) {
          setPriceData([game]);
          setPriceActive(true);
        }

        // Say how the request was read only when it was really rewritten
        // ("gta 5" → Grand Theft Auto V), not for a change of case.
        const rewritten = game.title.toLowerCase() !== typed.toLowerCase()
          && !!alias && alias.toLowerCase() !== typed.toLowerCase();
        return {
          text: formatPriceMarkdown(game, { understoodFrom: rewritten ? typed : '' }),
          images: [],
          isCommand: true,
        };
      },
    },
    {
      // Folded /tip, /redpill and /lore into one — three near-identical
      // "give me a random nugget" commands were splitting the help menu for
      // no real gain. Picks one of the three categories per call; the tip
      // body lives inline here (unchanged from the old /tip), redpill and
      // lore delegate to runRedpill/runLore above (their bodies, unchanged).
      trigger: '/discover',
      description: 'Random gaming tip, secret, or lore drop (live + curated)',
      emoji: '🎲',
      action: async () => {
        const category = ['tip', 'redpill', 'lore'][Math.floor(Math.random() * 3)];
        if (category === 'redpill') return runRedpill();
        if (category === 'lore') return runLore();

        // ── Try live Reddit scrape first (60% of the time, 2.5s timeout) ──
        if (REDDIT_ENABLED && Math.random() < 0.6) {
          try {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 2500);
            // r/gamingtips + r/truegaming + r/gaming aggregated, top of week
            const subs = ['gamingtips', 'truegaming', 'gaming'];
            const sub = subs[Math.floor(Math.random() * subs.length)];
            const url = `/api/reddit/r/${sub}/top.json?t=week&limit=30`;
            const res = await fetch(url, { signal: ctrl.signal });
            clearTimeout(t);
            if (res.ok) {
              const data = await res.json();
              const posts = (data?.data?.children || [])
                .map(p => p?.data)
                .filter(p =>
                  p && !p.stickied && !p.over_18 &&
                  p.score > 30 &&
                  ((p.selftext && p.selftext.length > 100 && p.selftext.length < 1500) || p.title.length > 40)
                );
              if (posts.length > 0) {
                const pick = posts[Math.floor(Math.random() * posts.length)];
                const title = (pick.title || '')
                  .replace(/^\[(?:tip|psa|guide|til|advice)\][\s:]*/i, '')
                  .replace(/^(?:tip|psa|guide|til|advice)[\s:]+/i, '')
                  .trim();
                let body = (pick.selftext || '').trim();
                // Tidy reddit-isms
                body = body
                  .replace(/&amp;#x200B;/g, '')
                  .replace(/&amp;/g, '&')
                  .replace(/&#x200B;/g, '')
                  .replace(/\n{3,}/g, '\n\n')
                  .slice(0, 700);
                if (body.length > 80 || title.length > 40) {
                  return {
                    text: `## Live Pro Tip — fresh from the gaming community\n\n**${title}**\n\n${body}${body.length === 700 ? '…' : ''}\n\n*— shared by r/${pick.subreddit} this week (${pick.score.toLocaleString()} upvotes)*`,
                    images: [],
                    isCommand: true,
                  };
                }
              }
            }
          } catch { /* silent fallback to curated */ }
        }

        // ── Curated fallback bank (~85 tips, themed and deduped) ──────────
        const TIPS = [
          // FPS / multiplayer
          'Always check your **mini-map** every 3–5 seconds. Most deaths come from not tracking enemy movement.',
          '**Footsteps matter.** In any FPS, crouching reduces your audio signature to nearly zero.',
          '**Pre-aim corners.** Whip your crosshair at head-height where an enemy *might* peek before you commit to looking.',
          '**Reload between fights, never during.** A slow reload at the wrong moment ends matches.',
          '**Sound is information.** Wear headphones — locating an enemy by ear is a 30%+ skill ceiling raise in any shooter.',
          'In team shooters, **trade kills are wins.** Don\'t solo-push — peek with a teammate watching the same angle.',
          '**Flashbangs and smokes are mid-fight tools, not opening moves.** Use them when you\'re committed to a push, not from spawn.',
          '**Crosshair placement > flicks.** If your crosshair is already at head-height, you don\'t need fast aim.',
          '**Stop holding right-click constantly.** ADS-walking slows you down. Hipfire close, ADS only when an enemy peeks.',
          '**Dropshotting works once.** After that, the enemy expects it. Keep them guessing.',

          // RPG / open world
          'Dying in a new area is **free intel.** Note enemy positions, patrol routes, and loot before your next attempt.',
          '**Inventory management is a skill.** Sort by weight or value regularly — you will always find something to drop.',
          'If a boss has a yellow glow on its attack windup, **interrupt it.** Almost every modern game punishes ignored casts.',
          'Every RPG has a **"broken" build.** Experiment with passive abilities — they are almost always underrated.',
          '**Talk to every NPC twice.** Many games gate quests behind a second dialogue trigger after a key event.',
          '**Read item descriptions in full.** Devs hide mechanic hints, lore, and quest leads in flavor text constantly.',
          'When a boss feels impossible, **leave and come back at +2 levels.** Most "souls-lite" games scale enemies linearly.',
          '**Don\'t hoard consumables.** A potion in your bag at the end credits is a wasted item.',
          '**Dodge timing > dodge spam.** Watch the wind-up, dodge on the *commit* frame, not the telegraph.',
          'In open-world games, **fast travel as little as possible early on.** You learn the map by walking it.',
          '**Side quests sometimes outclass the main quest.** Always check the quest log before the point of no return.',
          '**The "weak" stat is rarely weak.** A min-maxed underdog stat often unlocks broken late-game scaling.',
          '**Save before every major decision.** The game will not remind you. Cloud saves can be a lifesaver.',
          '**Use parry over block** when the option exists — parries usually skip damage AND open punish windows.',

          // Competitive / mental game
          'The best players lose **intentionally** sometimes. Dying teaches you map layouts faster than winning.',
          'After 3 losses in a row, **stop queuing.** Tilt costs more rank than skill gain in a recovery session.',
          'Watch a VOD of YOUR loss, not your win. **Wins teach nothing — losses teach everything.**',
          '**Pick one champ/agent/character per week.** Mastery beats variety in ranked.',
          'When stuck on rank, **change your warmup routine** before changing your build. Aim is a state, not a setting.',
          '**Mute toxic teammates immediately.** Every second arguing in chat is a second not winning.',
          '**Hydration affects reaction time** more than RAM does. Drink water mid-session.',
          '**Take a 5-min break every 50 minutes.** Looking at distance for 30s resets your eye fatigue.',
          'When you\'re losing, **slow down your decisions** — the brain speeds up under tilt and makes worse calls.',

          // Speedrun / optimization
          'For any game, the **fastest route is rarely the obvious one.** Check speedrun.com — there\'s a 99% chance someone found a skip.',
          '**Frame-perfect tricks are a myth for 99% of players.** Most useful skips have a 5–10 frame window — practice them.',
          'A **pause-buffer** can save you from 90% of "i had no time" deaths in action games.',
          '**Menus are slower than you think.** Speedrun routes optimize menu navigation as aggressively as combat.',

          // Settings / hardware
          'Most pros play on **lower sensitivity** than you think — sub-30cm/360° in shooters is normal.',
          '**Disable mouse acceleration** in your OS. Period. There\'s never a competitive reason to keep it on.',
          'Your **monitor refresh rate matters more than your GPU** for competitive play. 144Hz beats 240Hz beats 60Hz, but 1080p beats 4K for visibility.',
          '**Cap your FPS slightly below your monitor\'s refresh rate** to reduce input lag from frame queueing.',
          'For controller players: **deadzone too high = input lag, too low = drift.** 4–6% is the sweet spot for most sticks.',
          '**Custom button mapping isn\'t cheating** — claw grip and paddle remaps are why pros react faster.',
          'A **wired mouse and headset** beat any wireless model for competitive latency, even in 2025.',

          // MMO / live service
          'In any MMO, **find a guild before you out-level the early content.** Solo MMO is a slog.',
          '**Daily chores are a trap** in live-service games. Skip them once a week — your sanity > FOMO.',
          'New seasons reset the meta. **Don\'t pay for a battle pass on day one** — wait 48h to see if exploits get patched.',
          'In gacha games, **save your premium currency** for the rate-up banners with kit synergy. Whaling losers is the #1 regret.',

          // Mobile / casual
          '**Mobile games on PC emulators** unlock keyboard binds and bigger screens — most games allow it under their TOS.',
          'For mobile shooters, a **simple finger guard or grip case** outperforms expensive trigger attachments for most players.',
          'In **Clash Royale / TFT / Marvel Snap**, deck-tracker apps are legal and free. Use them.',

          // Strategy / fighting
          'In fighting games, **block first, attack second.** Defense unlocks the meta — pure offense plateaus at low rank.',
          'In RTS games, **scout every 90 seconds.** Information beats unit count.',
          'In any deckbuilder/auto-chess, **commit to a comp by mid-game.** Pivoting late = always losing economy.',
          'In strategy games, **the "boring" build (more economy)** wins more than the flashy aggression rush.',

          // General gaming wisdom
          'If a game has **photo mode**, take screenshots — you\'ll thank yourself when revisiting old saves years later.',
          '**Refund window:** Steam, GOG, Epic all allow refunds within ~2h of playtime. Use it. Don\'t suffer through bad games.',
          '**Patch notes are a cheat sheet.** Read them every update — devs literally tell you what\'s strong now.',
          'When stuck, **try a fresh character build instead of grinding.** New mechanics are more fun than +5 levels.',
          '**Co-op is hard mode in most games.** Enemy scaling usually makes 2-player tougher than solo.',
          '**Backup your saves to the cloud.** Even single-player games. One corrupted file = 80h gone.',
          'For RPGs: **always over-prepare for the boss before "boss-coded" cutscenes.** Sell unused gear, max consumables.',
          'When buying a game, **wait for a -50% sale** unless it\'s a service-game season pass with FOMO content.',
          'Most games have a **dynamic difficulty curve.** Dying multiple times in a row often makes the next attempt easier — don\'t give up.',
          '**Read the in-game tutorials at least once.** Modern UIs hide critical mechanics behind tooltip-only explanations.',
          'In any souls-like, **fashion souls is a viable build.** Looking cool gives a real psychological tilt advantage.',

          // Streaming / recording
          'If you\'re streaming, **set up Shadow-replay** (NVIDIA Shadowplay / AMD ReLive) — clip your highlights without thinking.',
          'Use **OBS scene profiles**, not one massive config. Switching games shouldn\'t mean rebuilding your overlay.',
          '**Discord push-to-talk** > open mic, every time. No one wants to hear your keyboard chatter on stream.',

          // Recovery / health
          'After a 4h+ session, **stand up and stretch your wrists.** Gamer\'s tendinitis is real and lifelong.',
          'Bright monitor + dim room = **eye strain in 60 minutes.** Add a $15 bias light behind your screen.',
          '**Sleep > grinding.** Reaction time drops 25% after sleep deprivation — equivalent to playing while mildly drunk.',
          '**Wrist rests are not a meme.** They prevent ulnar nerve compression that wrecks long-term aim.',

          // Pricing / library
          'Bought a game and bouncing off it? **Refund it within 2 hours.** Don\'t guilt yourself into a slog.',
          'On Steam, **wishlist + sale alert > impulse buying.** Most games hit 50% off within 6 months.',
          'Free game claim policy: **Epic giveaways stack forever.** Claim every Thursday even if you\'ll never play it — you might.',

          // Genre-specific gold
          'In Soulsbornes: **leveling Vigor / HP first** carries new players further than any weapon upgrade.',
          'In Roguelikes (Hades, Isaac, Slay the Spire): **commit to a build by floor 2.** Indecision = death.',
          'In Survival games (Valheim, Subnautica, Terraria): **build a small base near the next biome before exploring it.** Travel time kills momentum.',
          'In Stealth games: **distractions > kills.** A pebble thrown is a guaranteed reroute; a kill is a body to hide.',
          'In Racing games: **brake earlier, exit faster.** "Slow in, fast out" beats "fast in, panic brake".',
          'In Platformers: **always use coyote-time.** Most modern platformers give you 4–8 frames of jump grace after leaving a ledge.',

          // Meta lessons
          'The "best" weapon in any game isn\'t the highest-damage one — **it\'s the one that fits your playstyle.**',
          'When you finish a game, **leave a Steam review.** It helps the next player decide and supports the dev.',
          'Before buying DLC, **check if the base game\'s ending is satisfying.** Some DLCs are essential, others are optional fluff.',
          'Don\'t play **multiplayer when sleep-deprived.** You\'ll tank your rank AND form bad habits that stick.',
          'Every gamer has a "comfort game" they replay. **Lean into it during burnout.** Trying to force fun in a new game just amplifies the slump.',
        ];

        return {
          text: `## Pro Tip Unlocked\n\n${TIPS[Math.floor(Math.random() * TIPS.length)]}`,
          images: [],
          isCommand: true,
        };
      },
    },
    {
      trigger: '/konami',
      description: 'Unlock the legendary Konami cheat code Easter Egg',
      emoji: '🎮',
      action: async () => ({
        text: `## ↑ ↑ ↓ ↓ ← → ← → B A\n\n**KONAMI CODE ACCEPTED. 30 LIVES GRANTED.**\n\n> *The Konami Code was created by developer Kazuhisa Hashimoto in 1986 while testing Gradius. He found the game too hard, so he added a cheat. He forgot to remove it before shipping. Players discovered it, and a legend was born.*\n\n| Code Origin | Game | Effect |\n|-------------|------|--------|\n| 1986 | Gradius | Full power-up |\n| 1988 | Contra | 30 lives |\n| 2007 | ESPN.com | Unicorn confetti |\n| 2013 | Google | Searches in Wingdings |\n\n**One of the most recognized button combinations in human history.**`,
        images: [],
        isCommand: true,
      }),
    },
  ], [clearChat, stealthMode]);

  // Routes reads and writes to whichever transcript is active. Deriving these
  // once (rather than branching at each call site) keeps every path correct as
  // new commands are added.
  const activeMessages = stealthMode ? stealthMessages : messages;
  const setActiveMessages = stealthMode ? setStealthMessages : setMessages;

  const processCommand = async (text) => {
    const trimmed = text.trim().toLowerCase();
    const cmd = SLASH_COMMANDS.find(c => trimmed === c.trigger || trimmed.startsWith(c.trigger + ' '));
    if (!cmd) return false;
    // Any command moves the conversation on from the last price card,
    // /price included: it opens a fresh one only if it finds the game.
    dismissPrice();
    // Pass any text after the trigger as args (e.g. "/price elden ring" → "elden ring")
    const args = text.trim().slice(cmd.trigger.length).trim();
    setCommandPending(cmd.trigger);
    let result;
    try {
      result = await cmd.action(args);
    } finally {
      setCommandPending(null);
    }
    if (result === null) return true; // e.g. /clear — no message
    // A command that is really a well-phrased question (/missables): the
    // caller sends `prompt` to the model and shows what the player typed.
    if (typeof result?.prompt === 'string') return { prompt: result.prompt };
    const cmdMessage = {
      id: Date.now().toString(),
      text: result.text,
      sender: 'ai',
      images: result.images || [],
      isCommand: true,
    };
    // /stealth itself flips the mode, so re-read it rather than using the
    // value captured when this render started — otherwise the confirmation
    // lands in the transcript we just switched away from.
    const target = cmd.trigger === '/stealth' ? setStealthMessages : setActiveMessages;
    if (cmd.trigger === '/stealth') {
      // Entering: show the banner in the stealth transcript. Leaving: the
      // stealth transcript is already discarded, so it belongs in the normal one.
      (stealthMode ? setMessages : setStealthMessages)(prev => [...prev, cmdMessage]);
    } else {
      target(prev => [...prev, cmdMessage]);
    }
    return true;
  };

  /** Save one message to the signed-in player's history. Never in stealth. */
  const saveMessage = (msg) => {
    if (!user || stealthMode) return;
    supabase.from('chat_messages').insert({
      user_id: user.id, text: msg.text, sender: msg.sender, images: msg.images || [],
    }).select('id').single().then(({ data, error }) => {
      if (error) console.error('History sync error:', error);
      else if (data?.id) rowIds.current.set(msg.id, data.id);
    });
  };

  const sendMessage = async (text, attachments = []) => {
    // What the model is asked. Usually the same as what the player typed; a
    // command like /missables swaps in a fuller question but the transcript
    // still shows the command.
    let prompt = text;

    // ── Slash commands ──────────────────────────────────────────────────────
    if (text.trim().startsWith('/')) {
      const handled = await processCommand(text);
      if (handled?.prompt) prompt = handled.prompt;
      else if (handled) return;
    }

    // One answer at a time. The buttons are disabled while one is running;
    // this covers anything that slips through (a key press mid-render).
    if (abortControllerRef.current) return;

    // ── Double-submit guard ────────────────────────────────────────────────
    // Only catches the same text sent twice within a few seconds (a double
    // Enter). It used to block ANY repeat of the last question forever, and
    // the old 2-second cooldown dropped messages typed right after a fast
    // answer — both silently, after the input box had already been cleared,
    // so the player's message just vanished. The server rate-limits abuse.
    const now = Date.now();
    if (
      attachments.length === 0
      && text.trim() === lastMessageRef.current
      && now - lastSentAtRef.current < DOUBLE_SUBMIT_MS
    ) {
      return;
    }
    lastSentAtRef.current = now;

    // Build user message with optional image previews
    const userMessage = {
      id: Date.now().toString(),
      text,
      sender: 'user',
      // What was really asked, when it isn't what was typed (/missables).
      ...(prompt !== text ? { prompt } : {}),
      // Store preview URLs for display (not the raw base64)
      images: attachments.map(a => ({
        previewUrl: `data:${a.mimeType};base64,${a.data}`,
        mimeType: a.mimeType,
      })),
    };

    lastMessageRef.current = text.trim(); // record for duplicate guard

    setActiveMessages((prev) => [...prev, userMessage]);
    
    saveMessage(userMessage);
    await runTurn({ prompt, attachments, history: activeMessages });
  };

  /**
   * Ask for one answer: gather what the browser can, stream the reply in, keep
   * it. `history` is the conversation before the question.
   */
  const runTurn = async ({ prompt, attachments = [], history, fresh = false }) => {
    setIsLoading(true);
    setIntel([]);
    setStreamStage('starting');
    dismissPrice();
    const priceTurn = priceSeq.current;

    // Create a new AbortController for this request
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const { signal } = controller;

    const aiMessageId = `${Date.now()}-ai`;
    // Collected here as well as in state: the finished message keeps its feed.
    let feed = [];
    let liveMeta = null;
    let placeholderAdded = false;
    let answered = false;
    const noteIntel = (row) => {
      feed = addIntel(feed, row);
      setIntel(feed);
    };
    const patchAnswer = (patch) => setActiveMessages((prev) => {
      const idx = prev.findIndex((m) => m.id === aiMessageId);
      if (idx === -1) return prev;
      const next = [...prev];
      next[idx] = { ...next[idx], ...patch };
      return next;
    });
    const pacer = createTextPacer((visible) => {
      if (!placeholderAdded) {
        placeholderAdded = true;
        setStreamStage(null);
        setActiveMessages((prev) => [...prev, {
          id: aiMessageId, text: visible, sender: 'ai', images: [], meta: liveMeta, intel: feed, streaming: true,
        }]);
        return;
      }
      patchAnswer({ text: visible });
    });
    // Stop pressed while the last lines are still appearing: the answer is
    // already here, so show the rest at once instead of trailing on.
    signal.addEventListener('abort', () => pacer.flush(), { once: true });

    try {
      // ─── SPEED OPTIMIZATION ────────────────────────────────────────────
      // Skip client-side scraping entirely for non-game-related queries
      // (greetings, meta-questions about the bot, casual chitchat). The
      // omniscience layer on the server still fans out when needed.
      let redditContext = '';
      let wikiContext = '';
      let priceContext = '';

      // Price is opt-in, not "opt-out to never" — it used to be gated so
      // hard nothing ever re-enabled it, so asking "what's elden ring cost"
      // in plain English got silently zero price data. The regex gate below
      // is cheap (no network) and only trips for messages that plausibly ask
      // about buying, cost, or a discount, so this stays rare exactly like
      // the original design intended — it just now actually fires sometimes.
      const priceSubject = looksLikePriceQuestion(prompt) ? extractPriceSubject(prompt) : '';

      // Always run client-side scraping. Scope is handled conversationally by
      // the model itself now — there is no pre-filter here and no refusal gate
      // on the server, so every message gets full context gathering.
      const [redditResult, wikiResult, priced] = await Promise.all([
        bounded(searchReddit(prompt), EXTRA_CONTEXT_MS, signal),
        bounded(searchWikis(prompt), EXTRA_CONTEXT_MS, signal),
        priceSubject ? bounded(lookupPrice(priceSubject), PRICE_CONTEXT_MS, signal) : null,
      ]);

      if (redditResult) {
        redditContext = redditResult;
        noteIntel({ source: 'reddit', title: '' });
      }
      if (wikiResult) {
        wikiContext = wikiResult;
        noteIntel({ source: 'fandom-wiki', title: '' });
      }
      // A miss and an unreachable CheapShark both add nothing; only a real
      // hit becomes context for the model and lights up the price card.
      const pricedGame = priced?.game || null;
      if (pricedGame) {
        priceContext = formatPriceContext([pricedGame]);
        noteIntel({ source: 'cheapshark', title: pricedGame.title || '' });
        if (priceTurn === priceSeq.current) {
          setPriceData([pricedGame]);
          setPriceActive(true);
        }
      }

      // Step 2: Call AI with all gathered context + attachments.
      // Streamed so the retrieval phase (live search, scraping, OCR) shows
      // real progress instead of a blank spinner, and tokens render as they
      // generate rather than after the whole answer completes.
      const aiResponse = await streamChatResponse(prompt, history, {
        redditContext,
        wikiContext,
        priceContext,
        attachments,
        signal,
        fresh,
        ephemeral: stealthMode,
        spoiler: loadSpoilerPrefs(),
        onStage: (stageName, detail) => {
          setStreamStage(detail ? `${stageName}:${detail}` : stageName);
        },
        onIntel: noteIntel,
        onMeta: (m) => {
          liveMeta = { ...(liveMeta || {}), links: m.links || [], game: m.game || null };
          if (placeholderAdded) patchAnswer({ meta: liveMeta });
        },
        onDelta: pacer.push,
        onReset: pacer.reset,
      });

      // Let the last lines finish appearing before the final text replaces them.
      await pacer.drain();
      pacer.stop();
      setStreamStage(null);

      // Spoiler Shield: the server spotted "I just beat Margit" in this turn.
      // Remember it on this device so the next session starts shielded too.
      // Never in stealth — the server marks those turns unlearned anyway.
      const learned = aiResponse.meta?.spoiler;
      if (!stealthMode && learned?.learned && learned.game && learned.progress) {
        setGameProgress(learned.game, learned.progress);
      }

      // "Give it a minute" invites the user to send the same question again;
      // the duplicate guard would otherwise swallow that retry without a word.
      if (aiResponse.meta?.rateLimited || aiResponse.meta?.error) lastMessageRef.current = '';

      // The website's only usage wall: chat-proxy's 429 (per-minute/hour/day
      // limits, looser when signed in). There is no paid web tier, so `tier`
      // is just anonymous vs signed in; `scope` says which window ran out.
      if (aiResponse.meta?.rateLimited) {
        const scope = typeof aiResponse.meta.scope === 'string' ? aiResponse.meta.scope : null;
        track('quota_hit', { tier: userId ? 'signed_in' : 'anon', scope });
      }

      const aiImages = (aiResponse.images || []).map(img => ({
        previewUrl: `data:${img.mimeType};base64,${img.data}`,
        mimeType: img.mimeType,
      }));

      const aiMessage = {
        id: aiMessageId,
        text: aiResponse.text,
        sender: 'ai',
        images: aiImages,
        meta: aiResponse.meta || null,
        intel: feed,
      };

      // The server post-processes the full response (follow-up chips,
      // uncertainty scrubbing), so the final text supersedes the streamed
      // deltas. Replace in place when we streamed; append when we didn't.
      if (placeholderAdded) {
        patchAnswer({ ...aiMessage, streaming: false });
      } else {
        setActiveMessages((prev) => [...prev, aiMessage]);
      }

      // Error and rate-limit replies are about this moment, not the
      // conversation — saving them put "try again" notes into history.
      const transient = aiResponse.meta?.error || aiResponse.meta?.rateLimited;
      if (!transient) saveMessage(aiMessage);
      answered = !transient;
    } catch (error) {
      const partialText = pacer.flush();
      // Whatever streamed before a Stop or a failure stays readable, but it's
      // no longer in progress. Left marked as streaming, it kept the live
      // region busy and the spoiler guard in its mid-stream mode for good.
      setActiveMessages((prev) => (prev.some((m) => m.streaming)
        ? prev.map((m) => (m.streaming ? { ...m, streaming: false, meta: { ...(m.meta || {}), partial: true } } : m))
        : prev));

      // AbortError = user clicked Stop — don't show any error message
      if (error.name === 'AbortError') {
        // Kept like any answer: the question was saved, and coming back to it
        // with nothing under it looked like the reply had been lost.
        if (partialText.trim().length >= 40) saveMessage({ id: aiMessageId, text: partialText, sender: 'ai' });
        return;
      }
      console.error(error);
      lastMessageRef.current = ''; // let the user retry the same message
      // Not saved to history (see above), and marked so it can't be shared.
      setActiveMessages((prev) => [...prev, {
        id: (Date.now() + 1).toString(),
        text: "**The connection dropped.** Try again; if it keeps happening, give it a minute.",
        sender: 'ai',
        images: [],
        meta: { error: true },
      }]);
    } finally {
      // After Stop and a quick new question, this turn is no longer the current
      // one and must not end the new one. (Stop clears the loading state itself.)
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setIsLoading(false);
      }
    }
    return answered;
  };

  /** Ask the question behind an answer again and replace the answer. */
  const retryAnswer = async (answerId) => {
    if (abortControllerRef.current || isLoading) return;
    const at = activeMessages.findIndex((m) => m.id === answerId);
    let q = at - 1;
    while (q >= 0 && activeMessages[q].sender !== 'user') q--;
    if (at < 0 || q < 0) return;
    const question = activeMessages[q];
    const dropped = activeMessages.slice(q + 1);
    setActiveMessages(activeMessages.slice(0, q + 1));
    const answered = await runTurn({
      prompt: question.prompt || question.text,
      attachments: attachmentsOf(question),
      history: activeMessages.slice(0, q),
      fresh: true,
    });
    // The saved answer goes only once a new one has replaced it.
    const ids = dropped.map((m) => rowIds.current.get(m.id)).filter((id) => id != null);
    if (answered && user && !stealthMode && ids.length) {
      const { error } = await supabase.from('chat_messages').delete().eq('user_id', user.id).in('id', ids);
      if (error) console.error('History sync error:', error);
    }
  };

  return {
    messages: activeMessages,
    stealthMode,
    stealthFx,
    isLoading,
    commandPending,
    streamStage,
    sendMessage,
    cancelRequest,
    clearChat,
    intel,
    retryAnswer,
    priceActive,
    priceData,
    dismissPrice,
    SLASH_COMMANDS,
  };
}
