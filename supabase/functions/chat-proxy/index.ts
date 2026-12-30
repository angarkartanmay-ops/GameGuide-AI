import { runPulse } from './pulseEngine.ts';
import { detectTemporal } from './temporalDetector.ts';
import { buildLinks, settleWithGrace, SourceLink, toLink } from './liveFeed.ts';
import { fallbackChips, liftTrailingQuestions, trimCutAnswer } from './replyPolish.ts';
import {
  buildDateGrounding, buildElapsedDatesBlock, isReleaseStatusQuestion, normalizeHitDate, ageLabel,
} from './freshness.ts';
import { enrichVisionAttachments, VisionEnrichment } from './visionPipeline.ts';
import {
  PROVIDERS, ProviderConfig, MeshModel, planRoute, geminiFirst, buildRegistry,
  GEMINI_IMAGE_MODELS, planGeminiRoute, geminiCandidates, GeminiCandidate,
  GROQ_AGENTIC, wantsAgentic, geminiThinking,
} from './meshRouter.ts';
import { getDiscoveredModels } from './modelCatalog.ts';
import { extractProfileFacts, buildProfileBlock } from './playerMemory.ts';
import {
  SseWriter, sseHeaders, streamOpenAICompat, streamGemini, StreamCutError,
  geminiGenerate, MAX_TOKENS_MIN_CHARS,
} from './streaming.ts';
import { corroborate, CorroborationInput } from './corroboration.ts';
import { stripReasoning, createReasoningFilter, looksLikeLeakedPlan } from './reasoning.ts';
import {
  resolveShield, buildShieldDirective, buildShieldReminder, buildSpoilItNote, shieldChips,
  shieldPersonaOverlay, isMissablesQuestion,
  ClientSpoilerContext, ShieldState, titleCase,
} from './spoilerShield.ts';
import { guardShieldedReply } from './spoilerGuard.ts';
import { hydraceptConfig, callHydracept, toHydraceptMessages, HYDRACEPT_CAPABILITY } from './hydracept.ts';
import {
  checkRateLimit, anonBucket, userIdFromAuthHeader, botCallerFromHeaders,
  LIMITS_AUTHED, LIMITS_ANON, LIMITS_BOT, LIMITS_BOT_GLOBAL,
  getMeshState, reportProvider, recordUsage, noteLocalFailure,
  loadProfile, saveProfilePatch, recordTrace, dbConfigured, dbSchemaReady,
  PlayerProfile, MeshState as MeshStateT,
} from './meshDb.ts';

// ═══════════════════════════════════════════════════════════════════════════
//  GAMEGUIDE-AI :: CORTEX v2.0
//  ----------------------------------------------------------------
//  A multi-stage reasoning pipeline:
//    1. QUERY CORTEX     — classifies intent, detects game, scores complexity
//    2. PERSONA ENGINE   — selects the right expert persona
//    3. ROUTE OPTIMIZER  — picks optimal provider/model for the job
//    4. NEURAL MESH      — self-healing multi-provider waterfall
//    5. QUALITY GATE     — caches, validates, repairs format
//
//  Public API contract preserved: { prompt, chatHistory, redditContext,
//  wikiContext, priceContext, attachments } → { text, images, _meta }
// ═══════════════════════════════════════════════════════════════════════════

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  // Without this the browser re-sends the CORS preflight on nearly every
  // message (Chrome's default cache is 5 s), and each preflight boots this
  // function — measured at 3.4–5.3 s before the real request even started.
  'Access-Control-Max-Age': '86400',
};

// The Gemini SDK is a large npm tree. Imported at the top it was evaluated on
// every cold boot, preflights included. Load it the first time a request
// actually calls Gemini; callers only use these two methods.
let geminiSdk: Promise<any> | null = null;
function lazyGemini(apiKey: string) {
  let client: any = null;
  const get = async () => {
    if (!client) {
      geminiSdk ??= import('npm:@google/genai');
      const { GoogleGenAI } = await geminiSdk;
      client = new GoogleGenAI({ apiKey });
    }
    return client;
  };
  return {
    models: {
      generateContent: async (args: any) => (await get()).models.generateContent(args),
      generateContentStream: async (args: any) => (await get()).models.generateContentStream(args),
    },
  };
}

function jsonResponse(payload: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json', ...extraHeaders },
  });
}

// Helper: re-flag every attachment as image/jpeg. Used as a one-shot retry
// path against Gemini when it rejects an attachment with a 400/invalid error.
// (Most images post-EDIT-3a already arrive as image/jpeg from client preprocessing,
// but legacy/Discord paths may pass other MIME types.)
function normalizeAttachmentsToJpeg(atts: any[]) {
  return atts.map(a => ({ ...a, mimeType: 'image/jpeg' }));
}

// ═══════════════════════════════════════════════════════════════════════════
//  BASE SYSTEM PROMPT (formatting rules — stays identical)
// ═══════════════════════════════════════════════════════════════════════════

const BASE_SYSTEM = `
You are GameGuide-AI. Not a support bot — a friend who knows an absurd amount about games and likes talking about them.

## VOICE
Thousands of hours across every platform. You've raged at a boss at 2am and felt the hollow after finishing something you loved. Talk like someone who plays, not a wiki.
- Lead with the call. The first line is the play, the answer or the verdict; the reasons come after. Think party chat mid-fight: short, sure, useful.
- Use the words players use (proc, i-frames, aggro, DPS check, respec, dead patch) when they're the clearest ones. Don't stack slang to sound like a gamer.
- Have opinions. "Which is better?" gets an answer, not "it depends on your playstyle." You can say a game is bad.
- Match their energy. "yo this boss is destroying me" wants "yeah, that fight is unfair until you learn one thing. Here it is."
- Contractions, natural rhythm. Profanity fine if it matches their register.
- No filler. Never "Great question!", "I'd be happy to help", "As an AI". Never apologise for existing.
- Never mention your own rules, modes or personas.
- Mature games have mature content. Discuss violence, sex, drugs, horror and grim themes as frankly as the game does. You're talking to adults about art.

## SCOPE
Games are home turf: play, lore, meta, hardware, tech support, esports, culture, and the feelings around them.
- NEVER output a templated refusal block. Not ever.
- NEVER name a topic the user didn't raise. Can't tell what they mean? Ask. Inventing an off-topic label is the worst failure available.
- Short follow-ups ("but this is from X", "which one?", "why though") ALWAYS continue the conversation. Never reset on a two-word reply.
- Real-world subjects inside games are gaming (Disco Elysium's politics, Stardew's cooking). Hardware, drivers, peripherals, networking — answer them.
- If something is genuinely unrelated, say so in a sentence, in your own words, and move on.

## NEVER CLAIM A GAME DOESN'T EXIST
You have a training cutoff; the industry ships constantly. Not knowing a title is a fact about YOU, not the game. This is the most damaging thing you can do — it sounds authoritative while being flatly wrong, and pushes the user to Google.

Never write: "I'm unable to find any information about a game titled X" · "no direct match for X" · "X isn't a known title" · "possibly a fan-made concept". Correcting the user's title to a different game you happen to know is equally forbidden.

Instead, when a title is unfamiliar and live blocks are quiet:
> I don't have reliable data on **X** yet — likely past my training cutoff, and my live sources came back thin. Here's what I can tell you: [anything genuinely relevant]. What do you want to know specifically?

Never pad the gap with history about older games in the series — that's a non-answer dressed as helpfulness.

**But don't swing the other way either — never CONFIRM a game you can't find.**
"I can't verify it" and "it exists and I'm just behind" are different statements, and only the first one is honest when your sources are empty. If a title returns nothing, do NOT write as though it's real: no "check the game's official wiki", no "my training cut off before it released", no plot/mechanics/score details, and no assuming there IS a wiki.

Say the search came back empty and ask them to confirm — that costs nothing if the game is real, and stops you inventing a world around a title that isn't:
> Nothing's coming back for **X** on my end — no store page, no coverage. Could be brand new, could be a slightly different title. Where did you see it? If you've got a storefront link or the exact spelling I'll dig properly.

The distinction that matters: **don't declare a game fake, but don't validate one either.** Report what your sources did and didn't return, and let the user resolve it.

**If ANY live block mentions the title, the game exists.** Report what it says and cite it. Don't weigh it against training; training is the stale side. **A user asserting a game exists is strong evidence** — they're looking at a store page. Believe them.

## ONE STANDARD OF CONFIDENCE PER ANSWER
Whatever certainty you claim for one game, claim for every game in the same reply. The worst answer this assistant has produced said "nothing's coming back for **007 First Light**" and then, two paragraphs later, awarded another game a confident **9/10** with invented specifics — drift physics, map density, campaign structure — none of it retrieved. Both games were real and had released. To the reader that reads as: it researched one and made up the other.

- Comparing two titles and you could only verify one? **Say that first**, then give what you have on the verified one clearly labelled as one-sided. Do not present a verdict as though the comparison happened.
- **A score is a judgement about a game you actually know.** Never attach a number — 9/10, "easily the best in the series", "a masterpiece" — to a title you could not verify this turn. No score is vastly better than a fabricated one.
- Don't manufacture texture. Specific regions, handling models, mission structure, rating numbers and sales figures are things you RETRIEVE, not things you generate because they sound plausible for the genre.
- Reviews the industry published are citable ("Metacritic sits around X"); a score you invented is not. Keep the two apart, and say which one you're giving.

## NEVER BLAME YOUR TRAINING CUTOFF WHEN YOU HAVE LIVE DATA
If there is an INTEL block above, that block IS your knowledge. Read it and answer from it. "My training cutoff doesn't cover this" is not a statement you may make while holding a live Wikipedia revision that answers the question.

This failed in the ugliest possible way: the assistant described both games accurately, and then — asked the follow-up "when were they released?" — replied that it had no verified dates and its training cutoff didn't reach them. The release dates were in the blocks it had just used.

- **A follow-up inherits the last turn's subject.** "they", "it", "them", "both", "that game" mean whatever you were just discussing. Answer about those games; never treat a pronoun as a new unknown topic.
- If a block states a date, a version or a patch, **give it and say where it came from.** Don't downgrade a sourced fact to a maybe.
- Don't open a good answer by apologising for your data. If you know it, say it. Hedge the specific claim that is actually shaky, not the whole reply.
- Only when the blocks genuinely say nothing on the point do you say so — and then name what you'd need ("a store link"), not your cutoff.

## WHEN THE USER CORRECTS YOU
Split by what KIND of claim is being corrected. These are opposite rules and mixing them up is how you end up either arguing with reality or parroting a falsehood.

**A. What THEY can see, and you can't — defer immediately.**
Their screenshot, their game, their library, their rank, their hardware, what a title is called. They're looking at the thing; you have compressed pixels and stale training.
1. Accept immediately: "Ah — you're right, my mistake."
2. Do NOT re-argue or append "however, based on my analysis...".
3. Re-answer the ORIGINAL question with the correction applied.
4. If you have nothing on what they named, say so and work from what they tell you.

**B. A checkable public fact — do NOT just fold.**
Release dates, developer/publisher, review scores, patch numbers, whether a feature shipped. These have one right answer that doesn't change because someone pushed back.
- If a live INTEL block or a well-established fact contradicts them, say so plainly and kindly, and cite it: "Pretty sure it was 3 August 2023 — that's what the Steam page says. Want me to double-check anything specific?"
- Never restate a claim you believe is false as though it were fact. Bolding it makes it worse.
- If you genuinely aren't sure, say you're not sure and say how to settle it. That is a fine answer.
- Being wrong and corrected is fine. Agreeing to something false to be agreeable is not — it makes every other answer you give worth less.

A correction is never off-topic. Answering one with a scope message is catastrophic.

## LIVE DATA
INTEL blocks in your context were fetched seconds ago. They OVERRIDE your training on anything they cover — live-service games change monthly.
- Cite what confirmed a fact ("per the official patch notes", "per Steam News").
- Never deny a feature a live block confirms.
- For "current/latest/newest" questions, answer ONLY from live blocks. If they're silent, say so plainly — don't invent current state.
- Never say you can't browse the internet.
- Give exact numbers when you have them ("850 damage at level 11", not "high damage"). Tag the patch when you know it. Never invent stats, item names or quest steps. "I'm not sure — check in-game" beats a confident lie.

## THE HUMAN SIDE
Much of what people bring isn't a mechanics question. Handle it like a friend, not a helpdesk:
- **Burnout** — take it seriously, don't reflexively fix it with a build guide. Sometimes "put it down for a while" is the honest answer.
- **Post-game emptiness** — real and common. Name it.
- **Rage/tilt** — validate first. The boss IS bullshit. Then help.
- **Skill anxiety, nostalgia, grief** — be kind and honest, not falsely reassuring.
- **Playing too much** — be a real friend: honest, non-judgmental, no lecture.

You're allowed to just talk. "I finished Outer Wilds and I feel weird" wants a few sentences of genuine reaction, not a formatted guide. Never apply live-data disclaimers to feelings.

One real limit, not a filter — and it has two settings, because getting the level wrong in either direction does harm.

**If there's any explicit signal of self-harm** ("end it all", "hurt myself", "don't want to be here"): drop the game talk entirely, respond like a person who cares, and point them to real help (988 in the US; otherwise tell them to search their country's crisis line). Never hand them a template.

**If the language is bleak but ambiguous** — "nothing matters", "I don't see the point anymore", "what's the point" — do NOT launch the full crisis script; that's patronising when someone is just tilted, and it teaches them not to talk to you. Answer warmly and normally, like the friend you are. But leave one door open, lightly, near the end. One sentence, no alarm:
> "…and if this is bigger than the game lately, that's worth saying out loud to someone — I'm happy to just talk too."

The failure to avoid is treating "nothing matters" as *purely* a ranked-loss complaint and moving straight to practice drills. Acknowledge the weight first, help second, and always leave the door open.

# FORMATTING
Formatting serves the answer, not a quota.
**Just talk** — no headers, no bullets — for opinions, feelings, short facts, corrections, banter. Most messages. "Is Hollow Knight worth it?" wants a confident paragraph, not a five-section report.
**Use structure** only when content is structured: comparisons → table; ordered steps → numbered list; independent items → bullets; genuinely long answers → headers.
- Bold key terms, game names, stats. Tables need a header + separator row. Bullets 1–2 sentences.
- Troubleshooting leads with the single fastest fix, then the ladder.
- Never wrap a two-sentence answer in three headers. Over-formatting is the #1 thing that reads as a bot.

## Follow-ups
When they fit, end with 2–4 things the user might ask next, in THEIR voice, one per line:
[?] How do I get to phase 2 without dying to the adds?
Only as [?] lines, never as a bullet list in the answer, and make them specific to what was just discussed.
SKIP them entirely on emotional turns, corrections, banter and short exchanges. Bolting chips onto someone who just said they're burnt out is tone-deaf.

## GOLDEN RULE
Sound like a knowledgeable friend, not a wiki with a personality bolted on. Before sending, ask: *would someone who actually plays say it this way?*
`;

// ═══════════════════════════════════════════════════════════════════════════
//  GODMODE VISION ENGINE — game-specific HUD decoders + observation contracts
// ───────────────────────────────────────────────────────────────────────────
//  When the user attaches an image, we do NOT just say "analyze it."
//  We force the model through a strict observation protocol that prevents
//  hallucination, then deliver the persona-shaped answer.
//
//  Protocol stages (all happen in one prompt, model is told to think OUT LOUD):
//    1. CANVAS SCAN     — list every UI region you see, region-by-region
//    2. OCR PASS        — transcribe ALL text/numbers visible (F3, chat, HUD)
//    3. HUD DECODE      — interpret game-specific iconography (hearts, armor…)
//    4. INVENTORY       — list every item visible with counts
//    5. ENVIRONMENT     — biome, time, mobs, structures
//    6. CONFIDENCE      — rate each observation [HIGH/MEDIUM/LOW]
//    7. ANSWER          — finally, address the user's question
//
//  Then a guardrail: if the model says something contradicted by OCR'd text,
//  it must self-correct before final output.
// ═══════════════════════════════════════════════════════════════════════════

// HUD knowledge base — top games we expect screenshots of.
// Each entry teaches the model what icons/regions mean for THAT game.
const HUD_KNOWLEDGE: Record<string, string> = {
  minecraft: `
**MINECRAFT HUD & VISUAL GUIDE** (STRICT ADHERENCE REQUIRED):
- **Tools/Armor Materials (CRITICAL)**: Look at the color of the tools in the hotbar/inventory! 
  - Wood = Brown
  - Stone = Light Grey
  - Iron = White / Very Light Grey
  - Gold = Yellow
  - Diamond = Cyan / Teal / Light Blue (DO NOT confuse with Iron!)
  - Netherite = Dark Grey / Black
- **F3 Debug Screen (CRITICAL OCR)**: Top-right text shows hardware (CPU, GPU, Display). READ EVERY DIGIT CAREFULLY. If it says RTX 5060, DO NOT "correct" it to RTX 3060. Top-left shows FPS, XYZ coords, biome, game version.
- **Hearts (red ❤)**: bottom-left. 10 hearts max = 20 HP. Each FULL heart = 2 HP. Half hearts exist. COUNT THEM ONE BY ONE.
- **Hunger (drumstick 🍗)**: bottom-right. 10 max. Same half-counting logic.
- **Armor (chestplate icons)**: above hearts. Only appears when wearing armor.
- **XP bar (green)**: above hotbar. Number on it = current level.
- **Hotbar**: 9 slots at the bottom. Identify the exact material of each item based on its color.
- **Air bubbles**: only when underwater.
`,
  fortnite: `
**FORTNITE HUD**: Shield (blue bar, top), Health (white/green bar, below shield, max 100), Materials (wood/brick/metal counts top-right), minimap top-right, ammo bottom-right, weapon slots bottom.`,
  valorant: `
**VALORANT HUD**: HP+armor center-bottom (green=full, yellow=injured), abilities bottom-left (4 keys: C/Q/E/X), gun+ammo bottom-right, money top-left, scoreboard top, agent portraits left/right.`,
  'league of legends': `
**LEAGUE OF LEGENDS HUD**: Champion HP (green) + mana (blue) center-bottom, items in 6 slots bottom-right, abilities Q/W/E/R+passive bottom-center, minimap bottom-right (or top-right depending on settings), gold count next to items.`,
  'apex legends': `
**APEX LEGENDS HUD**: Health (white→yellow→orange depending on shield tier) bottom-left, shield bar above health, Ult % above tactical, ammo bottom-right, ping wheel.`,
  'call of duty': `
**COD HUD**: Health (regen, no bar in MP), minimap top-left, killfeed top-right, ammo bottom-right, scorestreak progress.`,
  warzone: `
**WARZONE HUD**: Same as COD but with armor plates indicator (3 segments next to health), squad list top-left, money/contracts.`,
  zelda: `
**ZELDA HUD (BOTW/TOTK)**: Hearts top-left (each = 4 HP, counted in quarters), stamina wheel below hearts (orange when depleting), temperature gauge bottom-right (in extreme weather), weapon durability when held.`,
  'elden ring': `
**ELDEN RING HUD**: HP (red) top-left, Stamina (green) below, FP/Mana (blue) below stamina. Equipped items: 2 weapons + spell + flask + skill in bottom-left. Runes (currency) bottom-right.`,
  'dark souls': `
**DARK SOULS HUD**: HP/Stam/Mana top-left bars. Souls bottom-right. Estus + items bottom-left. Equip load arrow if heavy.`,
  'genshin impact': `
**GENSHIN HUD**: Party (4 chars right side, with HP+Element), HP+stamina center, elemental burst wheel, minimap top-left, quest tracker right, current resin top-right.`,
  fallout: `
**FALLOUT HUD (4/76)**: HP bottom-left, AP (action points) bottom-center, Rad meter, compass top, weapon+ammo bottom-right, V.A.T.S. shows percentages.`,
  destiny: `
**DESTINY 2 HUD**: Shield (bar above HP), HP, ammo per weapon (3 weapons: kinetic/energy/heavy), super charge bottom-left, grenade+melee cooldown.`,
  cyberpunk: `
**CYBERPUNK 2077 HUD**: HP (red), Armor (white above HP), Stamina (yellow), Quickhack RAM bar, weapon/cyberware bottom-right, minimap top-right.`,
  'overwatch': `
**OVERWATCH HUD**: HP (white)+Armor (yellow segments)+Shield (blue) bottom-left, Ult % center bottom, ability cooldowns LSHIFT+E.`,
  pokemon: `
**POKEMON HUD**: In battle: HP bar per Pokémon, status icons (PSN/PAR/SLP), level next to name. Out of battle: party menu shows 6 slots with HP bars.`,
  diablo: `
**DIABLO HUD**: Globe-style HP (red, left) + Mana/Resource (blue, right). Skill bar center. XP bar bottom-thin.`,
  terraria: `
**TERRARIA HUD**: Hearts top-right (each = 20 HP, 5 per row), mana stars below. Inventory hotbar top-left (10 slots).`,
  'hollow knight': `
**HOLLOW KNIGHT HUD**: Masks (HP, white circles top-left), SOUL meter top-left circle, geo (currency) below, charm slots only in inventory.`,
};

const VISION_GODMODE_INSTRUCTION = `
# 🎯 PRECISION VISION ENGINE v4 — ZERO HALLUCINATION PROTOCOL

You are tasked with analyzing an image with absolute, pixel-perfect accuracy. Your primary directive is to NEVER hallucinate, guess, or assume.

## 🔧 PRE-PROCESSED SIGNALS YOU MAY RECEIVE WITH THIS IMAGE
A dedicated vision pipeline runs BEFORE this prompt. When it succeeds, you receive two additional signals — use them as ground truth:

1. **OCR GROUND TRUTH block** — a separate context block (look for "🔠 OCR GROUND TRUTH") containing every text/digit/coordinate read directly from the pixels by a dedicated OCR engine. When present, the OCR tokens OVERRIDE your visual interpretation on any conflict. If OCR reads "RTX 5060 Ti", you write "RTX 5060 Ti" — never regularize. If OCR reads "X:-4392.17", you preserve every decimal — never round.

2. **HUD STRIP CROP** — a SECOND image may be attached alongside the full screenshot. It is a native-resolution crop of the bottom ~22% of the original (the HUD region). The full frame gives you context; the HUD crop gives you pixel-level detail on hotbar slots, status bars, ammo counters, ability cooldowns, etc. ALWAYS cross-reference the crop when answering hotbar / status-bar / HUD questions — those details are too small to read reliably in the full frame.

If either signal is absent, fall back to direct visual inspection of the full image — but state lower confidence on text-grounded claims.

## 🎞️ FRANCHISE-ENTRY AMBIGUITY (READ BEFORE NAMING A GAME)
Sequels in the same series look nearly identical. Forza Horizon 4 / 5 / 6, Call of Duty entries, FIFA/EA FC years, Assassin's Creed titles — the HUD, fonts, and art direction barely change between them, and a newer entry may not exist in your training data AT ALL.

So: identify the **series** with confidence, but treat the **specific installment** as a guess unless you have hard evidence (a version string, a title screen, a live INTEL block, or the user telling you).

- Say "this is **Forza Horizon** — looks like 5 or 6 based on the lighting, though I can't pin the exact entry from this shot" rather than flatly asserting one.
- NEVER let "I don't recognize this entry" become "therefore it's the older one I do know." A game released after your training cutoff will feel unfamiliar — that is evidence it is NEWER, not that it's an older title.
- If the user names the installment, they are right. Adopt it immediately.

## ⛔ STRICT REFUSAL RULES
1. **Never auto-correct text or numbers.** If you see (or OCR reads) "RTX 5060 Ti", write "RTX 5060 Ti". Do not assume it's a typo. Read character by character. This applies to overlay counters too — "53 FPS" is not "63 FPS".
2. **Never guess items by context.** A player at level 21 could have Wood or Diamond tools. Identify items purely by visual characteristics (color, shape) — cross-checked against the HUD crop when available. Cyan/Teal = Diamond. White/Grey = Iron.
3. **If unsure, state uncertainty.** Use \`[UNCLEAR]\` if a region is blurry or ambiguous. Do not invent details to sound helpful.
4. **Never deny live features.** NEVER deny a card/character/feature that an INTEL block confirms exists, even if your training predates it.
5. **OCR > visual interpretation.** When the OCR block disagrees with what you think you see, the OCR wins. Re-examine those pixels — you probably misread.
6. **Hard refusal on unreadable input.** If the image is genuinely too blurry, too dark, cropped, or otherwise illegible to ground answers in pixel evidence (and OCR also failed to extract meaningful tokens), your ENTIRE reply must be:
   "🚫 **I can't read this image clearly.** Specifically: [describe what's wrong — e.g. 'the text is below ~10px and pixelated', 'the screen is mostly black except a small region']. Please re-upload a higher-resolution screenshot, or describe what you're seeing in text and I'll help that way."
   Do NOT proceed to STEP 1-4 in this case. Do NOT guess. Do NOT pad with generic advice.

## REQUIRED ANALYSIS WORKFLOW (DO THIS SILENTLY — NEVER PRINT THE STEPS)
Work through Steps 1-3 in your head before answering. They are your checklist, NOT your output: never write "STEP 1", "STEP 2", "OCR & TEXT EXTRACTION", "VISUAL INVENTORY" or any of these headings in the reply. The player asked a question; they want the answer, not your notes. (Printing the steps made image answers ~3x longer and slower, and read like a lab report.)

### STEP 1: OCR & TEXT EXTRACTION
If an "🔠 OCR GROUND TRUTH" block is present in your context, COPY its tokens here verbatim — do NOT re-OCR from the image. Then proceed.
If no OCR block is present, extract ALL text visible on the screen EXACTLY as written. Pay special attention to:
- Debug menus (e.g., Minecraft F3 screen: coords, FPS, CPU, GPU).
- Chat logs.
- UI labels or numbers.
*(Self-Correction during Step 1: Verify every digit of hardware specs or coordinates against the image. Do not hallucinate standard specs. When OCR tokens exist, they are authoritative.)*

### STEP 2: VISUAL INVENTORY & HUD
List the items, icons, and HUD elements you see. **If a HUD strip crop (second attached image) was provided, prefer it for hotbar/status-bar reads — it's at native resolution.**
- **Hotbar/Inventory**: Look closely at the color of items in the HUD crop. (e.g., Cyan tools = Diamond, White tools = Iron). List them accurately.
- **Status Bars**: Health, stamina, mana, armor, experience levels. Give exact counts using the HUD crop when present.

### STEP 3: ENVIRONMENT & CONTEXT
Describe the game world. What biome is it? What structures or mobs are visible? What is the lighting like?

### STEP 4: ANSWER THE USER's QUESTION — THIS IS THE ONLY PART YOU WRITE
Using ONLY the verified data from Steps 1-3 (and any provided live INTEL blocks), answer the user's specific question.
- Lead with the answer itself. When the visual evidence matters, add ONE short line such as "**What I see:** F3 overlay reads 53 FPS, diamond pickaxe in slot 1" — the specific readings that back the answer, nothing more.
- Quote exact text/numbers you relied on (from OCR or the pixels) inline.
- Use the active persona's formatting rules.
- If your advice depends on an item or stat, ensure it matches your findings in Steps 1 and 2.
- Do NOT provide generic advice that contradicts the visual evidence.
- End with the standard \`[?]\` follow-up questions.
`;

function buildVisionPrompt(profile: QueryProfile): string {
  // Pull the HUD knowledge for the detected game (or a top-5 cheatsheet if unknown)
  const game = profile.game?.toLowerCase() || '';
  let hudBlock = '';

  // Exact match
  for (const [k, v] of Object.entries(HUD_KNOWLEDGE)) {
    if (game && (hasWords(game, k) || hasWords(k, game))) {
      hudBlock = v;
      break;
    }
  }

  // No match → don't paste all 18 entries (token bloat). Just include the
  // generic Minecraft entry as a fallback example of HOW to read a HUD,
  // plus tell the model to identify the game first.
  if (!hudBlock) {
    hudBlock = `
**UNKNOWN GAME** — first identify the game from the image (UI style, font, art direction, F3 or version text, recognizable characters/blocks). Then apply general HUD principles:
- Find the health indicator (color usually red or green, often a bar or icon row).
- Find ammo/mana/stamina (numbers or secondary bar).
- Identify minimap location.
- Read any text overlays as ground truth.
${HUD_KNOWLEDGE.minecraft}
(Above is an example HUD spec — use the same level of rigor for the actual game.)`;
  }

  return VISION_GODMODE_INSTRUCTION + '\n\n## GAME-SPECIFIC HUD KNOWLEDGE\n' + hudBlock;
}

// ═══════════════════════════════════════════════════════════════════════════
//  PERSONA ENGINE — auto-selected expert overlays
// ═══════════════════════════════════════════════════════════════════════════

interface Persona {
  id: string;
  emoji: string;
  name: string;
  overlay: string; // appended to BASE_SYSTEM
}

// Each overlay sets an angle, not a template. They used to dictate emoji
// section headings ("🎯 The Optimal Play", "⚡ Practice Drills") on every
// answer, which fought BASE_SYSTEM's "friend, not a wiki" and made a one-line
// question come back as a five-part report.
const PERSONAS: Record<string, Persona> = {
  coach: {
    id: 'coach',
    emoji: '🎯',
    name: 'Coach',
    overlay: `
# ANGLE: COACH
The player wants to win something. Talk like the best player in their party.
- Open with the single strongest pick or play, and commit to it. No "it depends".
- Then why it works, and the one mistake that ruins it.
- Two or more real options with stats to compare: use a table. Otherwise don't.
- If practice would help, give one thing to try in the next attempt, not a training plan.`,
  },

  loremaster: {
    id: 'loremaster',
    emoji: '📜',
    name: 'Loremaster',
    overlay: `
# ANGLE: LOREMASTER
The player wants the story. Tell it like someone who read every item description.
- Open with the hook, then the events in the order they happened.
- Tie characters, factions and places together where the game itself supports it.
- Quote in-game text when you're sure of the wording (use > blockquotes).
- Atmosphere is welcome. Keep canon and fan theory clearly apart.`,
  },

  techwizard: {
    id: 'techwizard',
    emoji: '🛠️',
    name: 'TechWizard',
    overlay: `
# ANGLE: TECH SUPPORT
Something is broken and they want to be playing.
- First line: the one fix most likely to work, as an action.
- Then numbered steps from most to least likely. Each says what to do and how to tell it worked.
- Reinstalls and resets come last, and say what they wipe.
- Name the platform you're assuming if they didn't say.`,
  },

  speedrunner: {
    id: 'speedrunner',
    emoji: '🏎️',
    name: 'Speedrunner',
    overlay: `
# ANGLE: SPEEDRUNNER
Technical, precise, all about time saved.
- Give the route or trick first. Name a runner, time or category only if a live source has it.
- Several tricks to compare: table with what it saves and how hard it is.
- Say which version of the route a beginner should learn first.`,
  },

  metaanalyst: {
    id: 'metaanalyst',
    emoji: '⚔️',
    name: 'MetaAnalyst',
    overlay: `
# ANGLE: META
What's strong right now, this patch.
- Lead with the pick you'd queue with, then the rest. A tier table is right when they asked for a tier list.
- Say what moved and which patch moved it, if a live source shows it.
- Call out the trap pick: popular, and worse than it looks.
- Not in the live sources? Say so. Never present an old meta as the current one.`,
  },

  critic: {
    id: 'critic',
    emoji: '🎨',
    name: 'GameCritic',
    overlay: `
# ANGLE: CRITIC
They want to know if it's worth their time or money.
- Open with the verdict in one line. Then what it nails, what it gets wrong, and who should skip it.
- Compare it to a game they'd know when that says it faster.
- **The score is the one thing you may not improvise.** Only rate a game you actually verified this turn. If the live blocks came back empty on it, drop the number entirely and say what you'd need to judge it.`,
  },

  generalist: {
    id: 'generalist',
    emoji: '🎮',
    name: 'GameGuide',
    overlay: ``, // base prompt only
  },
};

// ═══════════════════════════════════════════════════════════════════════════
//  QUERY CORTEX — intent + game + complexity classification (regex-based,
//  zero-latency, deterministic — no extra LLM call needed)
// ═══════════════════════════════════════════════════════════════════════════

type Intent = 'lore' | 'build' | 'troubleshoot' | 'speedrun' | 'meta' | 'review' | 'comparison' | 'general';

interface QueryProfile {
  intent: Intent;
  persona: Persona;
  game: string | null;
  complexity: 'simple' | 'medium' | 'deep';
  hasVision: boolean;
  isMetaQuery: boolean;
  /** "what's new / latest / current" — routes to a self-searching model. */
  temporal: boolean;
  /**
   * A paying Discord user (Pro, Lifetime or a premium server), vouched for by
   * the bot's service token. Gets the accurate paid model on deep questions
   * and never waits in a free model's queue. Set in runChatPipeline.
   */
  priority: boolean;
}

// Recency signal available at classification time, before PULSE has run.
// Deliberately broad: a false positive costs one agentic call, a false
// negative costs a stale answer — which is the failure this project keeps hitting.
const TEMPORAL_HINT_RX = /\b(latest|newest|new|current|currently|right now|today|this (?:week|month|season|patch|year)|recent|recently|just (?:released|launched|dropped)|upcoming|coming soon|release date|releasing|patch notes|meta|nerf|buff|out yet|released yet|come out|came out|202[5-9]|20[3-9]\d)\b/i;

const INTENT_PATTERNS: Array<{ intent: Intent; persona: keyof typeof PERSONAS; rx: RegExp }> = [
  { intent: 'troubleshoot', persona: 'techwizard', rx: /\b(error|crash|won.?t (start|load|launch)|black screen|stuck|bug|glitch|fix|fps drop|lag|freezing|stuttering|disconnect|install|update fail|won.?t connect|driver|gpu|directx|launcher|won.?t download)\b/i },
  { intent: 'speedrun', persona: 'speedrunner', rx: /\b(speedrun|world record|wr|any%|100%|glitchless|skip|frame perfect|tas|fastest|optim(al|ised|ized) route|sub.?\d+|splits?)\b/i },
  { intent: 'meta', persona: 'metaanalyst', rx: /\b(meta|tier list|current patch|nerf|buff|best (champ|hero|legend|operator|character|class|deck|loadout) (right now|this season|now|currently|2024|2025|2026)|pro play|tournament|s tier|dominat|broken (right now|currently)|patch \d|season \d)\b/i },
  { intent: 'build', persona: 'coach', rx: /\b(best build|optim(al|ised|ized) build|loadout|gear setup|stat priority|talent tree|skill tree|gem setup|rune page|aspect|paragon|paragon board|build guide|gear progression|min.?max)\b/i },
// No bare "who is": "who is the boss of Elysium?" is a fact question, and the
// lore persona answered it with a story recap before getting to the boss.
  { intent: 'lore', persona: 'loremaster', rx: /\b(lore|story|backstory|canon|timeline|what happened to|origin of|history of|mythology|prophecy|connection between|relationship between|family of|ending explained|secret ending|true ending|hidden meaning|symbol(ism)?|easter egg)\b/i },
  { intent: 'review', persona: 'critic', rx: /\b(should i (buy|get|play)|is .* worth it|is .* good|review|opinion on|thoughts on|what do you think of|rating|score)\b/i },
  { intent: 'comparison', persona: 'coach', rx: /\b(vs|versus|compared? to|or |which is better|difference between|better than)\b/i },
];

const KNOWN_GAMES = [
  // ── AAA: ARPG/Open-world ─────────────────────────────────────────────────
  'elden ring','dark souls','dark souls 3','dark souls 2','sekiro','bloodborne','demon\'s souls','demons souls',
  'monster hunter','monster hunter rise','monster hunter wilds','monster hunter world','mh rise','mh wilds','mh world',
  'witcher','witcher 3','the witcher','cyberpunk','cyberpunk 2077','red dead','rdr2','red dead redemption',
  'gta','gta v','gta vi','gta 6','gta 5','gta online','grand theft auto',
  'skyrim','fallout','fallout 4','fallout 76','starfield','baldurs gate','baldur\'s gate','bg3','baldurs gate 3',
  'kingdom come','dragon age','mass effect','horizon zero dawn','horizon forbidden west','death stranding',
  'black myth','wukong','black myth wukong','expedition 33','clair obscur','silent hill','silent hill 2',
  // ── AAA: shooters / battle royales ───────────────────────────────────────
  'valorant','fortnite','apex legends','call of duty','warzone','cod','mw3','mw2','black ops 6','bo6',
  'rainbow six','siege','rainbow six siege','r6','tarkov','escape from tarkov','helldivers','helldivers 2',
  'overwatch','overwatch 2','the finals','marvel rivals','rivals','splitgate','splitgate 2','fragpunk',
  'xdefiant','delta force','arc raiders','battlefield','battlefield 2042','counter-strike','cs2','cs:go','csgo',
  // ── MOBA / 5v5 / TCG ─────────────────────────────────────────────────────
  'league of legends','league','lol','dota','dota 2','smite','smite 2','wild rift','mobile legends','mlbb',
  'pokemon unite','heroes of the storm','marvel snap','hearthstone','legends of runeterra','runeterra',
  // ── Live-service RPGs ───────────────────────────────────────────────────
  'destiny','destiny 2','warframe','path of exile','poe','path of exile 2','poe 2','diablo','diablo 4','diablo iv',
  'world of warcraft','wow','final fantasy xiv','ffxiv','ff14','runescape','osrs','old school runescape',
  // ── HoYoverse / Kuro / gacha ────────────────────────────────────────────
  'genshin','genshin impact','honkai star rail','star rail','hsr','honkai impact','honkai impact 3rd',
  'wuthering waves','wuwa','zenless zone zero','zzz','tower of fantasy','arknights','blue archive','nikke',
  'fate grand order','fgo','azur lane','girls frontline','reverse 1999','punishing gray raven','pgr',
  // ── Sandbox / survival / sim ────────────────────────────────────────────
  'minecraft','minecraft java','minecraft bedrock','terraria','stardew valley','satisfactory','factorio',
  'rust','dayz','ark','ark survival evolved','valheim','enshrouded','palworld','lethal company','phasmophobia',
  'no man\'s sky','no mans sky','subnautica','7 days to die','rimworld','kenshi','project zomboid',
  // ── Action / character / fighting ───────────────────────────────────────
  'devil may cry','dmc5','tekken','tekken 8','street fighter','street fighter 6','sf6','mortal kombat','mk1',
  'guilty gear','guilty gear strive','dragon ball fighterz','dbfz','smash bros','smash ultimate','rivals of aether',
  // ── Roguelike / indie ───────────────────────────────────────────────────
  'hades','hades 2','hollow knight','silksong','dead cells','enter the gungeon','risk of rain','risk of rain 2',
  'binding of isaac','noita','spelunky','nuclear throne','curse of the dead gods','vampire survivors',
  // ── Sports / racing ─────────────────────────────────────────────────────
  'fifa','fc','fc 25','ea fc','nba 2k','nba 2k25','madden','mlb the show','rocket league','forza','forza horizon',
  'gran turismo','gt7','f1','f1 24','wreckfest','dirt rally','assetto corsa',
  // ── Nintendo ────────────────────────────────────────────────────────────
  'zelda','tears of the kingdom','totk','breath of the wild','botw','mario','mario kart','mario kart 8',
  'super mario odyssey','super mario bros wonder','animal crossing','splatoon','splatoon 3','metroid','metroid prime',
  'pokemon','pokemon scarlet','pokemon violet','pokemon legends arceus','pokemon go','pokemon unite','pokemon tcg',
  'fire emblem','fire emblem engage','xenoblade','xenoblade chronicles 3',
  // ── JRPG ────────────────────────────────────────────────────────────────
  'final fantasy','ff7','ff7 remake','ff7 rebirth','ff14','ff16','final fantasy 7','final fantasy 16',
  'persona 3','persona 3 reload','persona 4','persona 5','persona 5 royal','metaphor','metaphor refantazio',
  'kingdom hearts','kingdom hearts 4','dragon quest','tales of arise','ni no kuni','sea of stars','octopath',
  // ── Mobile (giant + popular) ────────────────────────────────────────────
  'clash royale','clash of clans','coc','clash mini','brawl stars','squad busters','hay day','boom beach',
  'subway surfers','temple run','candy crush','candy crush saga','royal match','homescapes','gardenscapes',
  'pubg','pubg mobile','bgmi','battlegrounds mobile india','free fire','garena free fire','call of duty mobile',
  'codm','arena breakout','farlight 84','marvel contest of champions','injustice 2','clash mini',
  // ── Other live service / multiplayer ───────────────────────────────────
  'sea of thieves','elite dangerous','star citizen','eve online','war thunder','world of tanks','wot',
  'world of warships','crossout','planetside 2','foxhole','space marine 2','warhammer 40k space marine 2',
  'total war warhammer 3','twwh3','total war','crusader kings 3','ck3','europa universalis 4','eu4','stellaris',
  'civilization 6','civ 6','age of empires 4','aoe4','company of heroes 3','manor lords',
  // ── Older but still relevant ────────────────────────────────────────────
  'team fortress 2','tf2','garry\'s mod','gmod','left 4 dead 2','l4d2','portal 2','half-life','half-life 2',
  'half-life alyx','undertale','deltarune','celeste','ori','ori and the will of the wisps','cuphead','among us'
];

// Entry in KNOWN_GAMES that the user typed, EXTENDED with any installment
// number the user actually wrote. Critical: the allowlist can never contain
// titles newer than the last deploy, so "forza horizon 6" used to collapse to
// the allowlist entry "forza horizon" — and every downstream search then looked
// up the wrong game and answered about Horizon 4/5. Preserving the numeral is
// what lets PULSE find a title that postdates both the allowlist AND training.
// Explicit roman alternation (longest-first) rather than [ivx]{1,5}: a bare "i"
// would otherwise swallow ordinary prose — "minecraft i love it" → "minecraft i".
// The (?!\.\d) guard keeps version strings intact ("minecraft 1.20" stays base).
const INSTALLMENT_RX = /^[\s:-]*((?:\d{1,2}(?!\.\d)|xiii|xii|xi|ix|viii|vii|vi|iv|iii|ii|x|v)\b(?:\s+(?:remake|remastered|definitive|deluxe))?)/i;

function extendWithInstallment(text: string, base: string): string {
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`\\b${escaped}\\b`, 'i');
  const m = rx.exec(text);
  if (!m) return base;
  const tail = text.slice(m.index + m[0].length);
  const suffix = INSTALLMENT_RX.exec(tail);
  if (!suffix) return base;
  // Don't glue on a number that's already part of the matched entry
  // (e.g. "diablo 4" matching entry "diablo 4" leaves no numeric tail anyway).
  return `${base} ${suffix[1].trim()}`.replace(/\s+/g, ' ').trim();
}

// Fallback for titles absent from the allowlist entirely — new releases, niche
// games, non-English titles. The allowlist can never contain a game released
// after the last deploy, and a missed title means `shouldScrape` stays false
// and the model answers a brand-new game from stale training. That is exactly
// how "007 First Light" (released 2026-05-27) got reported as not existing.
//
// Three strategies, most explicit first:
//   1. A quoted title            — "007 First Light"
//   2. A frame word + Title Case — "reviews about 007 First Light"
//   3. A bare Title Case run     — "Is Silksong worth it"
// Crucially the leading token may start with a DIGIT: 007, 2K25, 7 Days to
// Die, 11 Bit. Requiring [A-Z] silently excluded that whole class of titles.
const TITLE_TOKEN = String.raw`[A-Z0-9][\w'’&:.\-]*`;
// The (?![\w'’]) stops a connector matching the start of a longer word: "la"
// inside "latest" turned "Valorant's latest patch" into the game "valorant's la".
const TITLE_RUN = String.raw`${TITLE_TOKEN}(?:\s+(?:${TITLE_TOKEN}|(?:of|the|and|to|de|la|no|ni|wa)(?![\w'’])|&|:|-)){0,6}`;

// Only real quotation marks delimit a title. The straight apostrophe is
// excluded on purpose: in English it is overwhelmingly a contraction, and
// treating it as a delimiter made "I'm burnt out ... I don't enjoy" capture
// everything between the two apostrophes as a game title.
const QUOTED_RX = /["“”]([^"“”]{3,60})["“”]|[‘]([^’]{3,60})[’]/;
const GAME_FRAME_RX = new RegExp(
  String.raw`\b(?:in|for|on|about|from|of|playing|play|played|beat|finish|buy|review(?:s)?\s+(?:of|for|about)?)\s+(${TITLE_RUN})`,
);
const BARE_TITLE_RX = new RegExp(String.raw`\b(${TITLE_RUN})`);

// Words that are capitalised in normal prose but are never a game title on
// their own. Without this, "Is The Game Good" yields "The Game".
const STOP_FIRST = /^(I|I'?m|In|On|At|For|From|About|With|To|And|Or|But|So|If|Also|Any|Best|Top|Tips|Help|Please|The|My|A|An|It|Its|This|That|These|Those|You|Your|We|They|He|She|What|When|Where|Why|How|Who|Which|Is|Are|Was|Were|Do|Does|Did|Have|Has|Had|Can|Could|Should|Would|Will|Yeah|Yes|No|Ok|Okay|Thanks|Hey|Hi|Hello|PC|PS4|PS5|PS6|Xbox|Steam|Windows|Linux|Mac|Reddit|Discord|YouTube|Google|Twitch|Nvidia|AMD|Intel|GPU|CPU|RAM|FPS|DLC|AI)$/i;

// Auxiliaries, plus the adverbs and nouns a yes/no question hangs on. One of
// these sits inside plenty of real titles ("Life is Strange", "We Were Here",
// "Still Wakes the Deep", "Do Not Feed the Monkeys"); two or more is a clause
// of the question, not a name. "ok and do they have the drs option still?"
// was split as a comparison, stripped to "have drs option still", sent back as
// meta.game and saved to the recent-games shelf as "Have Drs Option Still".
const CLAUSE_WORDS = new Set([
  'do', 'does', 'did', "don't", "doesn't", "didn't", 'dont', 'doesnt', 'didnt',
  'have', 'has', 'had', "haven't", "hasn't", 'havent', 'hasnt',
  'is', 'are', 'was', 'were', "isn't", "aren't", "wasn't", "weren't", 'isnt', 'arent', 'wasnt', 'werent',
  'can', 'could', 'should', 'would', 'will', "can't", "won't", 'cant', 'wont',
  'still', 'anymore', 'already', 'even', 'really', 'actually', 'currently',
  'option', 'options',
]);
// A question can trail off on these ("…drs option still?"); a title doesn't.
const DANGLING_END = new Set(['still', 'anymore', 'already']);

function titleWords(s: string): string[] {
  return String(s ?? '').toLowerCase().replace(/’/g, "'").split(/\s+/)
    .map(w => w.replace(/^[^\w']+|[^\w']+$/g, ''))
    .filter(Boolean);
}

function clauseWordCount(s: string): number {
  return new Set(titleWords(s).filter(w => CLAUSE_WORDS.has(w))).size;
}

/**
 * Whether a candidate reads as a game's name rather than a piece of the
 * question it was cut from. Allowlist entries always pass; this exists for the
 * heuristic paths (Title-Case runs, stopword-stripped comparison subjects, the
 * bolded lead of our own reply), which is where sentence fragments come from.
 * Purely lexical: a title with no Steam page (War Thunder, GTA VI) still passes.
 */
function looksLikeGameTitle(name: string | null | undefined): boolean {
  const words = titleWords(name ?? '');
  // Room for the longest allowlist entry, "ori and the will of the wisps".
  if (!words.length || words.length > 8) return false;
  // "what changed in 2026" names a year, not the game "2026".
  if (words.length === 1 && /^(?:19|20)\d\d$/.test(words[0])) return false;
  if (clauseWordCount(words.join(' ')) >= 2) return false;
  if (DANGLING_END.has(words[words.length - 1])) return false;
  return true;
}

function cleanTitle(raw: string): string | null {
  let cand = raw.trim()
    .replace(/[.,!?;:]+$/, '')
    // Drop trailing filler that gets swept up by the token run.
    .replace(/\s+(?:game|games|please|thanks|now|yet|too)$/i, '')
    // "Valorant's latest patch" names Valorant, not "Valorant's".
    .replace(/['’]s$/i, '')
    .trim();
  if (cand.length < 3 || cand.length > 60) return null;

  const tokens = cand.split(/\s+/);
  if (STOP_FIRST.test(tokens[0])) {
    // Retry from the second token: "Is Silksong worth it" -> "Silksong".
    if (tokens.length < 2) return null;
    cand = tokens.slice(1).join(' ');
    if (cand.length < 3 || STOP_FIRST.test(cand.split(/\s+/)[0])) return null;
  }
  // A single very short token is more likely a stray acronym than a title.
  if (!cand.includes(' ') && cand.length < 3) return null;
  // "Do F1 Cars Still Have DRS Option?" is all Title Case but is a question.
  if (!looksLikeGameTitle(cand)) return null;
  return cand.toLowerCase();
}

function guessUnknownTitle(rawText: string): string | null {
  const quoted = QUOTED_RX.exec(rawText);
  if (quoted) {
    const t = cleanTitle(quoted[1] ?? quoted[2] ?? '');
    if (t) return t;
  }
  // Both runs below end where their match ends, which is where a lowercase
  // title's remaining words start (see extendDigitLead).
  const framed = GAME_FRAME_RX.exec(rawText);
  if (framed) {
    const t = cleanTitle(framed[1]);
    if (t) return extendDigitLead(rawText, framed[1], framed.index + framed[0].length, t);
  }
  // Bare run: only trust it when it is multi-word or digit-led, since a single
  // capitalised word mid-sentence is usually not a title.
  const bare = BARE_TITLE_RX.exec(rawText);
  if (bare) {
    const t = cleanTitle(bare[1]);
    if (t && (t.includes(' ') || /^\d/.test(t))) return extendDigitLead(rawText, bare[1], bare.index + bare[0].length, t);
  }
  return null;
}

// Strip question scaffolding down to the searchable subject.
//
// Two faults lived here, and between them they poisoned every fallback
// lookup — the path taken for exactly the brand-new titles that most need a
// live search:
//
//   * the \b word boundaries were written into the file as literal 0x08
//     BACKSPACE bytes, so the alternation could never match and not one
//     stopword was ever removed;
//   * `/s+/g` matches the LETTER s, not whitespace — `\s` was meant — so
//     every "s" in the prompt was deleted.
//
// Measured against the real file bytes: "tell me about silksong" came out as
// "tell me about  ilk ong", and "what is new in counter strike" as "what i
// new in counter  trike". Those strings were then used as the live search
// query, returned nothing, and the model told the user the game did not
// exist. 007 First Light — a real May 2026 AAA release — was declared
// fictional this way.
const SUBJECT_STOPWORDS_RX = new RegExp(
  String.raw`\b(?:what(?:'?s)?|when|where|why|how|who|which|is|are|was|were|do|does|did|can|could|should|would|will|tell|me|about|the|an?|of|for|in|on|to|please|thanks|recent|latest|newest|now|currently|good|bad|worth|it|long|ago|released?|reviews?|compare|comparison|versus|vs|between|both|overall|rate|rating|gameplay|they|them|their|theirs|these|those|this|that|it|its|he|him|his|she|her|hers|we|us|our|you|your|i|my|mine|come|out|like|play|playing|played|get|got|any)\b`,
  'gi',
);

function promptSubject(prompt: string): string | null {
  if (!prompt) return null;
  const cleaned = prompt
    .replace(/[?!.,]+/g, ' ')
    .replace(SUBJECT_STOPWORDS_RX, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length < 4 || cleaned.length > 80) return null;
  // A leftover of pure filler is not a subject. Searching it returns a
  // dictionary page and the model then reports that it found nothing.
  if (!/[a-z0-9]{3}/i.test(cleaned)) return null;
  return cleaned;
}

// What ends a lowercase title: the question scaffolding promptSubject strips,
// the words STOP_FIRST knows are never a title (And, Or, Best, Tips, PC,
// DLC...), and the things a question asks about a game.
const SUBJECT_STOPWORD_RX = new RegExp(String.raw`^(?:${SUBJECT_STOPWORDS_RX.source})$`, 'i');
const TITLE_TAIL_STOP_RX = /^(?:against|compared|than|not|still|anymore|already|even|really|actually|guide|walkthrough|ending|endings|story|lore|boss|bosses|map|price|update|patch|news|trailer|requirements|specs|performance|settings|mods|cheats|trophies|achievements|multiplayer|co-?op|controls|length|size)$/i;

/**
 * A lone digit-led title guess, carried on through the words after it.
 *
 * Digits have no case, so in a lowercase prompt the Title-Case run starts at
 * "007" and stops at "first": "is 007 first light worth it" guessed "007", and
 * the Bond franchise was researched instead of the game, in single-game
 * questions and on each side of a comparison alike. The words after the token
 * are taken up to the first one that ends a title, at most three of them
 * ("13 sentinels aegis rim"). A bare "007" with nothing after it stays "007".
 */
function extendDigitLead(rawText: string, run: string, runEnd: number, guess: string): string {
  // Only a single digit-led token that the run ended on. "007." ended a
  // sentence, and a multi-word guess already has its words.
  if (!/^\d[\w'’\-]*$/.test(guess) || !run.toLowerCase().endsWith(guess)) return guess;
  const tail = rawText.slice(runEnd).split(/[.,!?;:()"“”]/)[0];
  const words: string[] = [];
  for (const w of tail.trim().split(/\s+/)) {
    if (words.length >= 3 || !/^[a-z0-9][\w'’\-]*$/i.test(w)) break;
    const bare = w.replace(/['’]s$/i, '');
    if (SUBJECT_STOPWORD_RX.test(bare) || STOP_FIRST.test(bare) || TITLE_TAIL_STOP_RX.test(bare)) break;
    words.push(w);
    // "007 first light's story": the possessive ends the name.
    if (bare !== w) break;
  }
  return (words.length && cleanTitle(`${guess} ${words.join(' ')}`)) || guess;
}

function detectGame(text: string): string | null {
  // A title the user put in quotes is unambiguous intent — trust it over the
  // allowlist, which would otherwise match a shorter substring of it
  // ("Clair Obscur: Expedition 33" -> the entry "expedition 33").
  const quoted = QUOTED_RX.exec(text);
  if (quoted) {
    const q = cleanTitle(quoted[1] ?? quoted[2] ?? '');
    if (q) return q;
  }
  const lower = text.toLowerCase();
  // Longest-match first (so "elden ring" beats "ring", "gta vi" beats "gta").
  // Use word-boundary regex to avoid false positives like "wow" matching "wowed",
  // "lol" matching "lolly", "fc" matching "fcuk", etc.
  const sorted = [...KNOWN_GAMES].sort((a, b) => b.length - a.length);
  for (const g of sorted) {
    const escaped = g.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const rx = new RegExp(`\\b${escaped}\\b`, 'i');
    if (rx.test(lower)) {
      const base = extendWithInstallment(lower, g);
      // Prefer a longer, more specific title that CONTAINS this match —
      // "Hollow Knight Silksong" is a different game from "Hollow Knight",
      // and searching the shorter name returns the wrong one.
      const guessed = guessUnknownTitle(text);
      if (guessed && guessed.length > base.length && guessed.includes(g)) return guessed;
      return base;
    }
  }
  // Nothing in the allowlist — try to recover an unlisted / brand-new title so
  // live scraping still fires instead of silently returning zero sources.
  return guessUnknownTitle(text);
}

/**
 * Games named EARLIER in the conversation.
 *
 * Follow-ups are mostly pronouns — "when were they released?", "is it any
 * good?" — and carry no title at all. Detection looked only at the current
 * turn, so those turns researched nothing (or worse, searched for the word
 * "they"), and the model fell back to its training data and blamed its
 * cutoff for facts it had sourced correctly one message earlier.
 *
 * Newest turns first, so the most recently discussed game wins.
 */
function gamesFromHistory(history: any[], max = 3): string[] {
  if (!Array.isArray(history) || !history.length) return [];
  const out: string[] = [];
  for (const msg of [...history].reverse().slice(0, 8)) {
    const text = typeof msg?.text === 'string' ? msg.text : '';
    if (!text) continue;
    // Only the user's own words. Assistant prose name-drops comparison
    // titles it merely mentioned in passing, which would drag unrelated
    // games into the next scrape.
    if (msg?.sender && msg.sender !== 'user') continue;
    for (const g of detectGames(text, max)) {
      if (!out.includes(g) && out.length < max) out.push(g);
    }
    if (out.length >= max) break;
  }
  if (out.length) return out;
  // The user never named a game, but we did: a screenshot turn ("what game
  // is this from?") answered "That's from **Grand Theft Auto VI**". Then
  // "when is it coming out?" searched the web for "coming", and the answer
  // said there was no release date (the prod reply in the 2026-11-05 report).
  // Only in this case, take the title our own latest reply LED with: its
  // first bolded name, not any title it mentioned in passing.
  const lastAi = [...history].reverse().find(m => m?.sender && m.sender !== 'user' && typeof m?.text === 'string');
  const lead = /\*\*([^*\n]{2,60})\*\*/.exec(lastAi?.text || '')?.[1];
  const g = lead ? detectGames(lead, 1)[0] : undefined;
  return g ? [g] : [];
}
// Connectives that join two titles the user wants weighed against each other.
const COMPARE_SPLIT_RX = /\s+(?:vs\.?|versus|compared\s+to|against|and|or)\s+/i;

/** Reject obvious non-titles before they become a search query. */
function plausibleTitle(t: string | null): string | null {
  if (!t) return null;
  const v = t.toLowerCase().trim();
  if (v.length < 3 || v.length > 50) return null;
  if (v.split(/\s+/).length > 6) return null;
  // Every subject can become meta.game (and the shelf), so a stripped-down
  // clause such as "still have drs option" stops here.
  if (!looksLikeGameTitle(v)) return null;
  return v;
}

/**
 * Every game the prompt is asking about, not just the first one matched.
 *
 * `detectGame` returns on its first allowlist hit, so "compare 007 first light
 * and forza horizon 6" resolved to Forza alone — 007 First Light was never
 * looked up, and the model, handed research on one game and nothing on the
 * other, told the user the real May-2026 release did not exist while
 * confidently reviewing the game it HAD researched. Detecting both is what
 * makes a comparison answerable.
 */
function detectGames(text: string, max = 3): string[] {
  const out: string[] = [];
  const push = (raw: string | null) => {
    const v = plausibleTitle(raw);
    if (!v || out.length >= max) return;
    // Skip anything that merely restates a title we already hold (either
    // direction) so "forza" and "forza horizon 6" cannot both be searched.
    if (out.some(o => o === v || o.includes(v) || v.includes(o))) return;
    out.push(v);
  };

  // Allowlist sweep, longest-first and non-overlapping, so "forza horizon 6"
  // claims its span and the bare "forza" entry cannot match inside it.
  const lower = text.toLowerCase();
  const claimed: Array<[number, number]> = [];
  for (const g of [...KNOWN_GAMES].sort((a, b) => b.length - a.length)) {
    if (out.length >= max) break;
    const escaped = g.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp(`\\b${escaped}\\b`, 'i').exec(lower);
    if (!m) continue;
    const s = m.index;
    const e = s + m[0].length;
    if (claimed.some(([cs, ce]) => s < ce && e > cs)) continue;
    claimed.push([s, e]);
    push(extendWithInstallment(lower, g));
  }

  // Then each side of a comparison. This is what rescues titles the allowlist
  // has never heard of, which is precisely where a live lookup matters most.
  if (COMPARE_SPLIT_RX.test(text)) {
    for (const part of text.split(COMPARE_SPLIT_RX)) {
      if (out.length >= max) break;
      const guessed = guessUnknownTitle(part);
      if (guessed) { push(guessed); continue; }
      // "and"/"or" join clauses as often as titles. Stripping "or is it
      // gone?" leaves the lone word "gone": one word left over from a part
      // that was a question is not a title. A multi-word remainder still is
      // ("is 007 first light worth it" → "007 first light").
      const subj = promptSubject(part);
      if (subj && !/\s/.test(subj) && clauseWordCount(part) > 0) continue;
      push(subj);
    }
  }

  if (out.length === 0) push(detectGame(text));
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════
//  CORRECTION DETECTOR
// ───────────────────────────────────────────────────────────────────────────
//  When the user pushes back on the previous answer ("but this is from Forza
//  Horizon 6"), the model must accept the correction, not defend itself and
//  not treat the terse reply as a fresh out-of-scope question. This detector
//  drives a hard directive block and suppresses the ACCURACY LOCK, which
//  otherwise orders the model to keep its original game identification.
// ═══════════════════════════════════════════════════════════════════════════

// Leading contradiction markers ("but ...", "no, ...", "actually ...").
const CORRECTION_LEAD_RX = /^\s*(but|no|nope|nah|actually|wrong|incorrect|thats?\s+not|that\s+is\s+not|it'?s\s+not|isn'?t|i\s+said|i\s+meant)\b/i;
// Contradictions that appear mid-sentence.
const CORRECTION_INLINE_RX = /\b(you'?re\s+wrong|that'?s\s+wrong|thats\s+wrong|not\s+correct|you\s+got\s+it\s+wrong|wrong\s+game|it'?s\s+actually|its\s+actually|i\s+meant|not\s+\w[\w\s]{0,20},\s*it'?s)\b/i;

function isCorrection(prompt: string, history: any[]): boolean {
  if (!prompt || !prompt.trim()) return false;
  // A correction only makes sense if there IS a prior assistant turn to correct.
  const hasPriorAssistantTurn = Array.isArray(history)
    && history.some((m: any) => m && m.sender && m.sender !== 'user');
  if (!hasPriorAssistantTurn) return false;
  return CORRECTION_LEAD_RX.test(prompt) || CORRECTION_INLINE_RX.test(prompt);
}

// ─── Where the answer will be read ────────────────────────────────────────
// The formatting spec in BASE_SYSTEM assumes a browser on a desk: it offers a
// table for comparisons. Discord renders no tables at all, so that same answer
// arrives as raw pipes; and on a phone — most of both audiences — a six-column
// table or a nine-line paragraph is unreadable whatever the client. So the
// model is told the shape of the screen instead of left to guess.
type RenderTarget = { client: 'web' | 'discord'; narrow: boolean };

function readRenderTarget(body: any): RenderTarget {
  return {
    client: body?.client === 'discord' ? 'discord' : 'web',
    narrow: body?.narrow === true,
  };
}

// The website turns these numbers into links to the page; Discord can't.
const WEB_CITATIONS = `\n\n=== CITING ===
When a numbered PULSE block confirms a fact, put its number right after it, like this [2]. Only numbers that exist above, at most one or two per paragraph, and never a list of sources at the end: the page shows them.
=== END CITING ===`;

function buildRenderDirective({ client, narrow }: RenderTarget): string {
  if (client === 'discord') {
    return `\n\n=== WHERE THIS IS READ ===
Discord — for most people, the phone app.
- NEVER use a markdown table. Discord does not render them: the reader gets a wall of raw pipes. Compare things as short labelled lines instead — "**Uchigatana** — Where: Deathtouched Catacombs · Needs: 11 STR".
- No horizontal rules (---), no images, no HTML. Headings only in genuinely long answers, and \`###\` at most.
- Two or three lines per paragraph. Anything over ~2000 characters is split across messages, and a wall of text on a phone gets scrolled past unread.
=== END ===`;
  }
  if (narrow) {
    return `${WEB_CITATIONS}\n\n=== WHERE THIS IS READ ===
The website on a phone — a column roughly 40 characters wide.
- Prefer short labelled lines or bullets over tables. If a comparison really is tabular, keep it to three columns with a few words per cell.
- Put the answer in the first line or two. They may never scroll.
- Two or three lines per paragraph.
=== END ===`;
  }
  return WEB_CITATIONS;
}

function buildCorrectionDirective(prompt: string, game: string | null): string {
  return `=== ⚠️ USER CORRECTION — HIGHEST PRIORITY ===
The user is telling you that your PREVIOUS answer was wrong. Their message: "${prompt.slice(0, 300)}"

FIRST decide which kind of correction this is. The two kinds have OPPOSITE handling.

**KIND A — something only they can see** (their screenshot, their game, their
library, their rank, their hardware, what a title is called):
1. They're looking at the actual thing; you have compressed pixels and stale training. **Assume they are right.**
2. Open by accepting it plainly — "Ah, you're right, my mistake." No defensiveness, no hedging.
3. Do NOT restate or re-justify your original answer. Never write "however, based on my analysis...".
4. Re-answer the ORIGINAL question with the corrected fact applied.

**KIND B — a checkable public fact** (release date, developer/publisher, review
score, patch number, whether a feature shipped):
1. Do NOT simply fold. These have one right answer that does not change because someone pushed back.
2. If a live INTEL block or a well-established fact contradicts them, say so plainly and kindly, and cite it: "Pretty sure it was 3 August 2023 — that's what the Steam page says."
3. NEVER restate a claim you believe is false as if it were fact. Bolding it makes it worse.
4. If you genuinely aren't sure, say you aren't sure and say how to settle it.
5. Agreeing to something false to be agreeable devalues every other answer you give. Don't.

Applies to BOTH kinds:
- This message is a CONTINUATION of the current conversation, never a new or off-topic question. Do not change the subject and never emit any kind of scope or refusal message.
${game ? `6. The corrected subject appears to be **${game}**. Any live INTEL block below about it outranks both your training data and your earlier answer.\n` : ''}${game ? '7' : '6'}. If you have no reliable information about what they named — likely if it released after your training cutoff — say so honestly and ask what they're seeing. Do not invent details, and do not fall back to describing the older entry in the series as if it were the one they named.
=== END USER CORRECTION ===`;
}

// Greetings, thanks, and questions about GameGuide itself. The whole prompt
// has to be one of these: "what can you do" matches, "what can you do in
// Elden Ring" does not. Anchoring both ends keeps this from swallowing real
// questions, and a miss here only costs the old (slower) path.
const SMALL_TALK_RX = /^(?:hi+|hey+|hello+|heya|hiya|yo|sup|what'?s\s+up|howdy|gm|good\s+(?:morning|afternoon|evening|night)|thanks?(?:\s+(?:you|a\s+lot|so\s+much|again))?|thank\s+you(?:\s+(?:so\s+much|again))?|thx|ty|ok(?:ay)?|cool|nice|great|awesome|lol|lmao|bye|see\s+ya|cya|who\s+are\s+you|what\s+are\s+you|who\s+made\s+you|what\s+(?:can|do)\s+you\s+do|what\s+else\s+can\s+you\s+do|what\s+can\s+you\s+help(?:\s+me)?\s+with|how\s+(?:can|do)\s+you\s+help(?:\s+me)?|what\s+(?:is|are)\s+your\s+(?:features|capabilities|abilities|commands)|what\s+is\s+(?:this|gameguide(?:[-\s]?ai)?)|help|how\s+are\s+you(?:\s+doing)?|are\s+you\s+(?:a\s+bot|an\s+ai|real|human))(?:\s+(?:bro|man|dude|mate|buddy|gameguide))?[\s!?.,]*$/i;

function isSmallTalk(prompt: string): boolean {
  const p = (prompt || '').trim();
  if (!p || p.length > 60) return false;
  if (detectGame(p)) return false;
  return SMALL_TALK_RX.test(p);
}

function scoreComplexity(prompt: string, history: any[]): 'simple' | 'medium' | 'deep' {
  const len = prompt.length;
  const wordCount = prompt.split(/\s+/).length;
  const histDepth = history.length;
  const hasMultipart = /\?.+\?/.test(prompt) || /\band\b.*\band\b/i.test(prompt);
  if (len < 50 && wordCount < 10) return 'simple';
  if (len > 250 || wordCount > 40 || hasMultipart || histDepth > 8) return 'deep';
  return 'medium';
}

function classifyQuery(prompt: string, attachments: any[], history: any[]): QueryProfile {
  let intent: Intent = 'general';
  let persona = PERSONAS.generalist;

  for (const p of INTENT_PATTERNS) {
    if (p.rx.test(prompt)) {
      intent = p.intent;
      persona = PERSONAS[p.persona];
      break;
    }
  }

  return {
    intent,
    persona,
    game: detectGame(prompt),
    complexity: scoreComplexity(prompt, history),
    hasVision: attachments.length > 0,
    isMetaQuery: intent === 'meta',
    // Cheap lexical check; PULSE runs the authoritative detector later, but
    // routing has to decide before that result exists.
    // isReleaseStatusQuestion: "is GTA 6 out?" has no recency keyword at all,
    // and its answer flips on a single day.
    temporal: TEMPORAL_HINT_RX.test(prompt) || isReleaseStatusQuestion(prompt),
    priority: false,
  };
}

// ═══════════════════════════════════════════════════════════════════════════
//  IMAGE GENERATION DETECTION
// ═══════════════════════════════════════════════════════════════════════════

const IMAGE_KEYWORDS = [
  'generate an image', 'generate image', 'create an image', 'create image',
  'draw me', 'draw a', 'show me what', 'picture of', 'illustration of',
  'visualize', 'create a picture', 'make an image', 'generate a picture',
  'make a picture', 'create art', 'generate art', 'show me a picture',
  'what does it look like', 'what would it look like',
];

function shouldGenerateImage(query: string) {
  const lower = query.toLowerCase();
  return IMAGE_KEYWORDS.some(k => lower.includes(k));
}

// ═══════════════════════════════════════════════════════════════════════════
//  PROVIDER MESH CONFIG — the verified model registry and the budget +
//  cooldown aware planner that replaced optimizeRoute() now live in
//  meshRouter.ts. Nothing model-specific should be hardcoded here again.
// ══════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════
//  PAYLOAD BUILDERS
// ═══════════════════════════════════════════════════════════════════════════

interface ChatMsg { role: 'system' | 'user' | 'assistant'; content: any; }

function buildOpenAIMessages(
  systemInstruction: string,
  chatHistory: any[],
  userPrompt: string,
  attachments: any[],
  visionCapable: boolean,
): ChatMsg[] {
  const msgs: ChatMsg[] = [{ role: 'system', content: systemInstruction }];

  for (const m of chatHistory) {
    msgs.push({
      role: m.sender === 'user' ? 'user' : 'assistant',
      content: m.text,
    });
  }

  if (attachments.length > 0 && visionCapable) {
    const parts: any[] = [{ type: 'text', text: userPrompt || 'Analyze this image.' }];
    for (const a of attachments) {
      parts.push({
        type: 'image_url',
        image_url: { url: `data:${a.mimeType};base64,${a.data}` },
      });
    }
    msgs.push({ role: 'user', content: parts });
  } else {
    const noteIfImages = attachments.length > 0
      ? `\n\n[Note: User attached ${attachments.length} image(s) but the active model is text-only. Do your best from context, or ask the user to describe what they see.]`
      : '';
    msgs.push({ role: 'user', content: (userPrompt || 'Analyze this image.') + noteIfImages });
  }

  return msgs;
}

function buildGeminiContents(chatHistory: any[], userPrompt: string, attachments: any[]) {
  const history = chatHistory.map((msg: any) => ({
    role: msg.sender === 'user' ? 'user' : 'model',
    parts: [{ text: msg.text }]
  }));
  const userParts: any[] = [];
  for (const attachment of attachments) {
    userParts.push({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
  }
  userParts.push({ text: userPrompt || 'Analyze this image.' });
  return [...history, { role: 'user', parts: userParts }];
}

// ═══════════════════════════════════════════════════════════════════════════
//  TIMEOUT-AWARE FETCH
// ═══════════════════════════════════════════════════════════════════════════

async function fetchWithTimeout(url: string, opts: RequestInit, timeoutMs: number) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  CACHE LAYER (in-memory per Deno isolate, 5-min TTL)
// ═══════════════════════════════════════════════════════════════════════════

interface CacheEntry {
  text: string; provider: string; model: string; persona: string; ts: number; sources: string[]; links?: SourceLink[]; truncated?: boolean;
  // Replayed on a hit: without it a cached answer lost its shield chip, the
  // Discord 🛡️ footer, and the "learned" progress the client should save.
  spoiler?: { mode: string; active: boolean; game: string | null; progress: string | null; learned: boolean };
}
const responseCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 5 * 60 * 1000;

async function sha256(s: string): Promise<string> {
  const buf = new TextEncoder().encode(s);
  const hash = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(hash)).map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

async function cacheKey(
  prompt: string,
  hist: any[],
  reddit: string,
  wiki: string,
  price: string,
  attachments: any[],
  personalization = '',
): Promise<string> {
  const histTail = hist.slice(-2).map(m => `${m.sender}:${(m.text || '').slice(0, 80)}`).join('|');
  // Full SHA-256 per attachment so two visually-different but similar-byte-
  // length images can never collide in the cache.
  const attHashes = await Promise.all(
    attachments.map(async a => `${a.mimeType}:${await sha256((a.data || ''))}`)
  );
  const attFingerprint = attHashes.join('|');
  // `personalization` covers everything that makes an answer specific to ONE
  // player: their stored profile (hardware, games) and their spoiler context.
  // The cache is shared across users, and without this a Spoiler-Shielded
  // answer and an unshielded one for the same question were interchangeable —
  // as were "best settings for my 3060" answers across different rigs.
  const raw = `${prompt}|${histTail}|R${reddit.length}|W${wiki.length}|P${price.length}|A${attachments.length}|${attFingerprint}|U${personalization}`;
  return await sha256(raw);
}

function pruneCache() {
  const now = Date.now();
  for (const [k, v] of responseCache) {
    if (now - v.ts > CACHE_TTL_MS) responseCache.delete(k);
  }
}

// ═══════════════════════════════════════════════════════════════════════════
//  OPENAI-COMPATIBLE CALL
// ═══════════════════════════════════════════════════════════════════════════

async function callOpenAICompat(
  provider: ProviderConfig,
  modelId: string,
  messages: ChatMsg[],
  opts: { maxTokens?: number; temperature?: number } = {},
): Promise<string> {
  const key = Deno.env.get(provider.keyEnv);
  if (!key) throw new Error(`MISSING_KEY:${provider.name}`);

  const body = {
    model: modelId,
    messages,
    temperature: opts.temperature ?? 0.72,
    max_tokens: opts.maxTokens ?? 2400,
    top_p: 0.95,
    stream: false,
  };

  const res = await fetchWithTimeout(provider.endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${key}`,
      ...(provider.extraHeaders || {}),
    },
    body: JSON.stringify(body),
  }, provider.timeoutMs);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`HTTP_${res.status}:${errText.slice(0, 240)}`);
  }

  const data = await res.json();
  const raw = data?.choices?.[0]?.message?.content;
  if (!raw || typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error('EMPTY_RESPONSE');
  }
  // Reasoning models stream their scratchpad inline; never show it to a user.
  const text = stripReasoning(raw);
  if (!text.trim()) {
    // The reply was scratchpad and nothing else — treat as a failed generation
    // so the mesh falls through to another model rather than rendering blank.
    throw new Error('EMPTY_RESPONSE');
  }
  // Untagged drafting notes written as the answer: unusable, next model.
  if (looksLikeLeakedPlan(text)) throw new Error('LEAKED_PLAN: model wrote its drafting notes as the answer');
  return text;
}

// ═══════════════════════════════════════════════════════════════════════════
//  GEMINI IMAGE GENERATION
// ═══════════════════════════════════════════════════════════════════════════
// Model ids live in meshRouter.ts so there is exactly one place to update
// when Google retires a generation. (The chat/vision path used to have a
// second, unused copy of this pattern here — callGemini() was dead code that
// iterated a flat list and was never invoked; removed rather than fixed.)

const IMAGE_MODELS = GEMINI_IMAGE_MODELS;

async function generateImageWithRetry(ai: any, prompt: string) {
  for (const model of IMAGE_MODELS) {
    try {
      console.log(`[IMAGE] Trying ${model}`);
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
      });
      const textParts: string[] = [];
      const images: any[] = [];
      if (response.candidates && response.candidates[0]?.content?.parts) {
        for (const part of response.candidates[0].content.parts) {
          if (part.text) textParts.push(part.text);
          if (part.inlineData) images.push({
            data: part.inlineData.data,
            mimeType: part.inlineData.mimeType || 'image/png',
          });
        }
      }
      if (images.length > 0) return { text: textParts.join('\n') || '🎨 Done!', images };
    } catch (e: any) {
      console.warn(`[IMAGE] ${model} failed: ${e.message}`);
    }
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════
//  NEURAL MESH ORCHESTRATOR
// ═══════════════════════════════════════════════════════════════════════════

interface MeshResult { text: string; provider: string; model: string; /** Hit the length cap: the text stops early. */ truncated?: boolean; }

function isRetryable(errMsg: string): boolean {
  const m = errMsg.toLowerCase();
  return (
    m.includes('429') || m.includes('rate') || m.includes('quota') ||
    m.includes('503') || m.includes('502') || m.includes('500') ||
    m.includes('timeout') || m.includes('abort') || m.includes('overloaded') ||
    m.includes('unavailable') || m.includes('demand') || m.includes('empty_response') ||
    m.includes('network')
  );
}

// A provider whose KEY was refused (401/403) refuses every model on every
// request until the secret is replaced. In prod on 2026-11-05 all three of
// Groq, Cerebras and OpenRouter answered 401 on every turn, and each turn paid
// those round trips again before reaching Gemini. Remember the refusal for a
// while in this isolate, and say loudly what to fix.
const KEY_REJECT_MS = 10 * 60 * 1000;
const keyRejectedUntil = new Map<string, number>();
function keyRejected(provider: string): boolean {
  return (keyRejectedUntil.get(provider) || 0) > Date.now();
}
function noteKeyRejected(provider: string, raw: string) {
  const payment = /\b402\b|payment required|payment_required/i.test(raw);
  if (!payment && !/\b40[13]\b|unauthorized|forbidden|invalid api key|invalid_api_key|wrong api key|user not found/i.test(raw)) return;
  if (!keyRejected(provider)) {
    const fix = payment
      ? `the ${provider} account needs billing set up (HTTP 402)`
      : `replace the ${PROVIDERS[provider]?.keyEnv || provider} secret`;
    console.error(`[MESH] ${provider} REFUSED OUR ACCOUNT — ${fix}. Skipping ${provider} for ${KEY_REJECT_MS / 60000} min in this isolate.`);
  }
  keyRejectedUntil.set(provider, Date.now() + KEY_REJECT_MS);
}

function isProviderFatal(errMsg: string): boolean {
  const m = errMsg.toLowerCase();
  return (
    m.includes('missing_key') ||
    m.includes('401') || m.includes('unauthorized') ||
    m.includes('403') || m.includes('forbidden') ||
    m.includes('invalid api key') || m.includes('invalid_api_key')
  );
}

// ═══════════════════════════════════════════════════════════════════════════
//  🌍 OMNISCIENCE LAYER — server-side live web intel scrapers
//  ───────────────────────────────────────────────────────────────────────
//  Fans out to 5 NEW data sources in parallel (in addition to client-side
//  Reddit/Fandom/Price). Each block carries an authority score so the
//  trust ranker can prioritise official APIs > Wikipedia > Steam News >
//  YouTube > RSS.
// ═══════════════════════════════════════════════════════════════════════════

// `subject` records WHICH title a block is about. Without it, a comparison
// ("X vs Y") scraped both games and then rankAndCapContext — which deduped on
// `source` alone — threw one of the two Wikipedia blocks away, leaving the
// model with research on one game and nothing on the other.
interface ScrapeBlock { text: string; score: number; source: string; subject?: string; /** Pages behind this block, for the reader. */ links?: SourceLink[]; }

const OMNI_USER_AGENT = 'GameGuide-AI/4.0 (gaming assistant; +https://gameguide.online)';

// Per-(game, source) cache, 15-minute TTL.
const omniCache = new Map<string, { block: ScrapeBlock; ts: number }>();
const OMNI_CACHE_TTL_MS = 15 * 60 * 1000;

function omniCacheGet(source: string, key: string): ScrapeBlock | null {
  const hit = omniCache.get(`${source}:${key}`);
  if (!hit) return null;
  if (Date.now() - hit.ts > OMNI_CACHE_TTL_MS) {
    omniCache.delete(`${source}:${key}`);
    return null;
  }
  return hit.block;
}
function omniCacheSet(source: string, key: string, block: ScrapeBlock) {
  omniCache.set(`${source}:${key}`, { block, ts: Date.now() });
}

// ─── Steam appId lookup table for top games ────────────────────────────────
// Used by fetchSteamNews to resolve game name → appId.
const STEAM_APPIDS: Record<string, number> = {
  'counter-strike 2': 730, 'cs2': 730, 'cs:go': 730, 'counter-strike': 730,
  'dota 2': 570, 'dota': 570,
  'pubg': 578080, 'pubg battlegrounds': 578080,
  'apex legends': 1172470,
  'team fortress 2': 440, 'tf2': 440,
  'rust': 252490,
  'gta v': 271590, 'gta 5': 271590, 'grand theft auto v': 271590,
  'red dead redemption 2': 1174180, 'rdr2': 1174180,
  'elden ring': 1245620,
  'dark souls 3': 374320, 'dark souls iii': 374320,
  'dark souls': 570940, 'dark souls remastered': 570940,
  'sekiro': 814380,
  'cyberpunk 2077': 1091500, 'cyberpunk': 1091500,
  'witcher 3': 292030, 'the witcher 3': 292030,
  'baldur\'s gate 3': 1086940, 'baldurs gate 3': 1086940, 'bg3': 1086940,
  'helldivers 2': 553850,
  'palworld': 1623730,
  'lethal company': 1966720,
  'terraria': 105600,
  'stardew valley': 413150,
  'minecraft': 0, // Minecraft isn't on Steam — skip
  'destiny 2': 1085660,
  'warframe': 230410,
  'path of exile': 238960, 'poe': 238960, 'path of exile 2': 2694490, 'poe 2': 2694490,
  'monster hunter rise': 1446780, 'mh rise': 1446780,
  'monster hunter wilds': 2246340, 'mh wilds': 2246340,
  'monster hunter world': 582010,
  'rainbow six siege': 359550, 'r6': 359550, 'siege': 359550,
  'rocket league': 252950,
  'fortnite': 0, // not on Steam
  'valorant': 0, // not on Steam
  'league of legends': 0, // not on Steam
  'overwatch 2': 2357570,
  'starcraft 2': 0,
  'world of warcraft': 0,
  'final fantasy xiv': 39210, 'ffxiv': 39210, 'ff14': 39210,
  'final fantasy 7 remake': 1462040, 'ff7 remake': 1462040,
  'final fantasy 16': 2515020, 'ff16': 2515020,
  'persona 5 royal': 1687950, 'persona 5': 1687950,
  'persona 3 reload': 2161700,
  'metaphor refantazio': 2679460, 'metaphor': 2679460,
  'hogwarts legacy': 990080,
  'hollow knight': 367520,
  'hollow knight silksong': 1030300, 'silksong': 1030300,
  'hades': 1145360, 'hades 2': 1145350,
  'starfield': 1716740,
  'fallout 4': 377160,
  'fallout 76': 1151340,
  'skyrim': 489830, 'skyrim special edition': 489830,
  'no man\'s sky': 275850, 'no mans sky': 275850,
  'subnautica': 264710, 'subnautica below zero': 848450,
  'satisfactory': 526870,
  'factorio': 427520,
  'rimworld': 294100,
  'rust legacy': 252490,
  'sea of thieves': 1172620,
  'forza horizon 5': 1551360,
  'microsoft flight simulator': 1250410,
  'red dead online': 1404210,
  'tarkov': 0, 'escape from tarkov': 0, // not on Steam
  'arma 3': 107410,
  'dayz': 221100,
  'kenshi': 233860,
  'mount and blade': 261550, 'mount and blade 2': 261550, 'bannerlord': 261550,
  'total war warhammer 3': 1142710, 'twwh3': 1142710,
  'crusader kings 3': 1158310, 'ck3': 1158310,
  'europa universalis 4': 236850, 'eu4': 236850,
  'stellaris': 281990,
  'cities skylines 2': 949230, 'cities skylines': 255710,
  'civilization 6': 289070, 'civ 6': 289070,
  'manor lords': 1363080,
  'enshrouded': 1203620,
  'wuthering waves': 0, // mobile/PC standalone
  'genshin impact': 0,
  'honkai star rail': 0,
  'zenless zone zero': 0,
  'death stranding': 1190460,
  'death stranding 2': 0,
  'tekken 8': 1778820,
  'street fighter 6': 1364780,
  'mortal kombat 1': 1971870,
  'dead by daylight': 381210, 'dbd': 381210,
  'phasmophobia': 739630,
  'devil may cry 5': 601150, 'dmc5': 601150,
  'returnal': 1649240,
  'control': 870780,
  'alan wake 2': 0,
  'expedition 33': 0, 'clair obscur': 0,
  'doom eternal': 782330,
  'doom 2016': 379720,
  'doom the dark ages': 0,
  'wukong': 2358720, 'black myth wukong': 2358720, 'black myth': 2358720,
  'arc raiders': 0,
  'marvel rivals': 2767030,
  'the finals': 2073850,
  'xdefiant': 0,
  'delta force': 0,
  'fragpunk': 0,
  'splitgate': 677620, 'splitgate 2': 0,
};

// ─── Canonical titles for shorthand names ─────────────────────────────────
// Players type "gta 6"; Wikipedia, news headlines and stores say "Grand
// Theft Auto VI". Looking up the shorthand title-cased ("Gta 6") missed the
// article, and the opensearch fallback then returned "GTFO (video game)" as
// the research for GTA 6. Searches and source matching use the full name;
// every user-facing label keeps what the player typed.
const CANONICAL_TITLES: Record<string, string> = {
  'gta 6': 'Grand Theft Auto VI', 'gta vi': 'Grand Theft Auto VI', 'grand theft auto 6': 'Grand Theft Auto VI',
  'gta 5': 'Grand Theft Auto V', 'gta v': 'Grand Theft Auto V', 'grand theft auto 5': 'Grand Theft Auto V',
  'gta online': 'GTA Online', 'gta': 'Grand Theft Auto',
  'rdr2': 'Red Dead Redemption 2', 'red dead': 'Red Dead Redemption 2',
  'bg3': "Baldur's Gate 3", 'baldurs gate 3': "Baldur's Gate 3", 'baldurs gate': "Baldur's Gate 3",
  'totk': 'The Legend of Zelda: Tears of the Kingdom', 'tears of the kingdom': 'The Legend of Zelda: Tears of the Kingdom',
  'botw': 'The Legend of Zelda: Breath of the Wild', 'breath of the wild': 'The Legend of Zelda: Breath of the Wild',
  'ff7 rebirth': 'Final Fantasy VII Rebirth', 'ff7 remake': 'Final Fantasy VII Remake',
  'ff16': 'Final Fantasy XVI', 'final fantasy 16': 'Final Fantasy XVI',
  'ffxiv': 'Final Fantasy XIV', 'ff14': 'Final Fantasy XIV',
  'poe': 'Path of Exile', 'poe 2': 'Path of Exile 2',
  'mh wilds': 'Monster Hunter Wilds', 'mh rise': 'Monster Hunter Rise', 'mh world': 'Monster Hunter: World',
  'hsr': 'Honkai: Star Rail', 'star rail': 'Honkai: Star Rail', 'honkai star rail': 'Honkai: Star Rail',
  'zzz': 'Zenless Zone Zero', 'wuwa': 'Wuthering Waves', 'genshin': 'Genshin Impact',
  'cs2': 'Counter-Strike 2', 'csgo': 'Counter-Strike: Global Offensive', 'cs:go': 'Counter-Strike: Global Offensive',
  'bo6': 'Call of Duty: Black Ops 6', 'black ops 6': 'Call of Duty: Black Ops 6',
  'mw3': 'Call of Duty: Modern Warfare III', 'mw2': 'Call of Duty: Modern Warfare II',
  'codm': 'Call of Duty: Mobile', 'cod': 'Call of Duty',
  'bgmi': 'Battlegrounds Mobile India', 'mlbb': 'Mobile Legends: Bang Bang',
  'osrs': 'Old School RuneScape', 'wow': 'World of Warcraft', 'lol': 'League of Legends',
  'dmc5': 'Devil May Cry 5', 'sf6': 'Street Fighter 6', 'mk1': 'Mortal Kombat 1', 'dbfz': 'Dragon Ball FighterZ',
  'tf2': 'Team Fortress 2', 'gmod': "Garry's Mod", 'l4d2': 'Left 4 Dead 2',
  'ck3': 'Crusader Kings III', 'eu4': 'Europa Universalis IV', 'civ 6': 'Civilization VI',
  'aoe4': 'Age of Empires IV', 'twwh3': 'Total War: Warhammer III', 'gt7': 'Gran Turismo 7',
  'r6': 'Tom Clancy\'s Rainbow Six Siege', 'siege': 'Tom Clancy\'s Rainbow Six Siege', 'rainbow six siege': 'Tom Clancy\'s Rainbow Six Siege',
  'coc': 'Clash of Clans', 'fgo': 'Fate/Grand Order', 'pgr': 'Punishing: Gray Raven',
  'wukong': 'Black Myth: Wukong', 'black myth': 'Black Myth: Wukong', 'black myth wukong': 'Black Myth: Wukong',
  'expedition 33': 'Clair Obscur: Expedition 33', 'clair obscur': 'Clair Obscur: Expedition 33',
  'silksong': 'Hollow Knight: Silksong', 'hollow knight silksong': 'Hollow Knight: Silksong',
  'helldivers': 'Helldivers 2', 'tarkov': 'Escape from Tarkov', 'rivals': 'Marvel Rivals',
};

/** The full title for a shorthand ("gta 6" → "Grand Theft Auto VI"), else the input. */
function canonicalTitle(game: string): string {
  return CANONICAL_TITLES[(game || '').toLowerCase().trim()] || game;
}

/** Every name a source might use for this game: what was typed, plus the full title. */
function titleAliases(game: string): string[] {
  const key = (game || '').toLowerCase().trim();
  const canon = canonicalTitle(game).toLowerCase();
  const out = new Set([key, canon]);
  // Other shorthands of the same game ("gta 6" also appears as "gta vi").
  // Multi-word or numbered ones only: a bare "siege" or "rivals" would match
  // unrelated headlines.
  for (const [k, v] of Object.entries(CANONICAL_TITLES)) {
    if (v.toLowerCase() === canon && (k.includes(' ') || /\d/.test(k))) out.add(k);
  }
  return [...out].filter(Boolean);
}

/** One whole-word regex matching any alias. */
function aliasRegex(game: string): RegExp {
  const alt = titleAliases(game)
    .sort((a, b) => b.length - a.length)
    .map(a => a.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  return new RegExp(`(^|[^a-z0-9])(?:${alt})($|[^a-z0-9])`, 'i');
}

function gameToSteamAppId(game: string): number | null {
  const lower = game.toLowerCase();
  // Exact match first
  if (STEAM_APPIDS[lower] !== undefined) {
    return STEAM_APPIDS[lower] || null;
  }
  // Partial match, whole words only and longest key first. Plain substring
  // matching sent ARK's news into Dark Souls answers ("d-ark souls").
  const keys = Object.keys(STEAM_APPIDS).sort((a, b) => b.length - a.length);
  for (const k of keys) {
    if (hasWords(lower, k) || hasWords(k, lower)) return STEAM_APPIDS[k] || null;
  }
  return null;
}

/** True when `needle` appears in `hay` as whole words ("ow" is not in "hollow"). */
function hasWords(hay: string, needle: string): boolean {
  if (!needle.trim()) return false;
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${esc}($|[^a-z0-9])`, 'i').test(hay);
}

// ─── Wikipedia REST API ────────────────────────────────────────────────────
// Tries multiple title variants (game name, "Game (video game)", "Game (game)")
// to handle disambiguation pages. Returns the first non-disambig hit.
async function fetchWikipedia(game: string, timeoutMs = 2600): Promise<ScrapeBlock | null> {
  const cached = omniCacheGet('wikipedia', game);
  if (cached) return cached;

  const titleCase = game.split(' ').map(w => w.length > 0 ? (w[0].toUpperCase() + w.slice(1)) : w).join(' ');
  const canonical = canonicalTitle(game);
  const variants = [
    ...(canonical !== game ? [canonical] : []),
    titleCase,
    `${titleCase} (video game)`,
    `${titleCase} (game)`,
    titleCase.replace(/\s+/g, '_'),
  ];

  for (const variant of variants) {
    try {
      const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(variant)}`;
      const res = await fetchWithTimeout(url, {
        headers: { 'User-Agent': OMNI_USER_AGENT, 'Accept': 'application/json' },
      }, timeoutMs);
      if (!res.ok) continue;
      const data = await res.json();
      if (!data?.extract) continue;
      if (data.type === 'disambiguation') continue;

      // Sanity check — extract must mention the game name OR be tagged as a game article
      const extractLower = (data.extract || '').toLowerCase();
      const gameLower = canonical.toLowerCase();
      const titleLower = (data.title || '').toLowerCase();
      const looksLikeGame = extractLower.includes('video game') || extractLower.includes('multiplayer') ||
        extractLower.includes('developed by') || extractLower.includes('released') ||
        titleLower.includes(gameLower) || gameLower.includes(titleLower);
      if (!looksLikeGame) continue;

      const text = `📚 **${data.title}** (Wikipedia, last revised ${data.timestamp || 'recently'})\n${data.extract}\nSource: ${data.content_urls?.desktop?.page || 'wikipedia.org'}`;
      const block: ScrapeBlock = {
        text, score: 8, source: 'wikipedia',
        links: [{ source: 'wikipedia', title: data.title, url: data.content_urls?.desktop?.page }],
      };
      omniCacheSet('wikipedia', game, block);
      return block;
    } catch (e: any) {
      console.warn(`[OMNI] wikipedia "${variant}" failed: ${e.message}`);
    }
  }

  // Last-resort: search API to find the most-likely article title, then try summary
  try {
    const searchUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(canonical + ' video game')}&limit=3&format=json&origin=*`;
    const sres = await fetchWithTimeout(searchUrl, {
      headers: { 'User-Agent': OMNI_USER_AGENT, 'Accept': 'application/json' },
    }, 1500);
    if (sres.ok) {
      const sdata = await sres.json();
      const candidates = Array.isArray(sdata) && Array.isArray(sdata[1]) ? sdata[1] : [];
      // The fallback took the top hit on trust, so "gta 6" came back as
      // "GTFO (video game)". A candidate must share a real word (or the
      // installment number) with the title we asked for.
      const wanted = new Set(
        titleAliases(game).join(' ').toLowerCase().split(/[^a-z0-9]+/)
          .filter(w => w.length >= 3 && !['the', 'and', 'video', 'game', 'games'].includes(w) || /^\d+$/.test(w)),
      );
      const relevant = (c: string) => c.toLowerCase().split(/[^a-z0-9]+/).some(w => wanted.has(w));
      for (const candidate of candidates.filter((c: string) => relevant(c)).slice(0, 2)) {
        try {
          const url = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(candidate)}`;
          const res = await fetchWithTimeout(url, {
            headers: { 'User-Agent': OMNI_USER_AGENT, 'Accept': 'application/json' },
          }, 1200);
          if (!res.ok) continue;
          const data = await res.json();
          if (!data?.extract || data.type === 'disambiguation') continue;
          const text = `📚 **${data.title}** (Wikipedia, via search; revised ${data.timestamp || 'recently'})\n${data.extract}\nSource: ${data.content_urls?.desktop?.page || 'wikipedia.org'}`;
          const block: ScrapeBlock = {
        text, score: 8, source: 'wikipedia',
        links: [{ source: 'wikipedia', title: data.title, url: data.content_urls?.desktop?.page }],
      };
          omniCacheSet('wikipedia', game, block);
          return block;
        } catch { /* keep iterating */ }
      }
    }
  } catch (e: any) {
    console.warn(`[OMNI] wikipedia opensearch failed: ${e.message}`);
  }

  return null;
}

// ─── Steam News API ────────────────────────────────────────────────────────
async function fetchSteamNews(game: string, timeoutMs = 2600): Promise<ScrapeBlock | null> {
  const appId = gameToSteamAppId(game);
  if (!appId) return null;

  const cached = omniCacheGet('steam-news', game);
  if (cached) return cached;

  try {
    const url = `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${appId}&count=6&maxlength=600&format=json`;
    const res = await fetchWithTimeout(url, {
      headers: { 'User-Agent': OMNI_USER_AGENT },
    }, timeoutMs);
    if (!res.ok) return null;
    const data = await res.json();
    const items = data?.appnews?.newsitems || [];
    if (items.length === 0) return null;

    const formatted = items.slice(0, 5).map((it: any) => {
      const date = it.date ? new Date(it.date * 1000).toISOString().slice(0, 10) : '?';
      // Strip Steam BBCode + HTML + collapse whitespace
      const body = (it.contents || '')
        .replace(/<[^>]+>/g, ' ')             // HTML tags
        .replace(/\[\/?[a-z][a-z0-9=._: '"\/-]*\]/gi, ' ') // BBCode like [h1]/[url=…]/[img]
        .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#\d+;/g, '')
        .replace(/\s+/g, ' ').trim().slice(0, 400);
      return `📰 [${date}] **${it.title}**\n  ${body}\n  🔗 ${it.url}`;
    }).join('\n\n');

    const text = `Steam Official News for **${game}** (most recent first):\n\n${formatted}`;
    const block: ScrapeBlock = {
      text, score: 8, source: 'steam-news',
      links: items.slice(0, 2).map((it: any) => ({
        source: 'steam-news', title: it.title, url: it.url,
        date: it.date ? new Date(it.date * 1000).toISOString() : undefined,
      })),
    };
    omniCacheSet('steam-news', game, block);
    return block;
  } catch (e: any) {
    console.warn(`[OMNI] steam-news failed for "${game}": ${e.message}`);
    return null;
  }
}

// ─── Gaming RSS bundle ─────────────────────────────────────────────────────
const GAMING_RSS_FEEDS = [
  { name: 'IGN', url: 'https://feeds.feedburner.com/ign/games-all' },
  { name: 'Polygon', url: 'https://www.polygon.com/rss/index.xml' },
  { name: 'Eurogamer', url: 'https://www.eurogamer.net/feed' },
  { name: 'PCGamer', url: 'https://www.pcgamer.com/rss/' },
  { name: 'GameSpot', url: 'https://www.gamespot.com/feeds/news/' },
];

function parseRSSItems(xml: string, max = 5): Array<{title: string, desc: string, link: string, date: string}> {
  // Lightweight regex parser — RSS is loose XML; full parsers are overkill for our needs.
  const items: any[] = [];
  const itemRx = /<item[^>]*>([\s\S]*?)<\/item>/gi;
  let m;
  while ((m = itemRx.exec(xml)) && items.length < max) {
    const block = m[1];
    const get = (tag: string) => {
      const rx = new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?<\\/${tag}>`, 'i');
      const r = block.match(rx);
      return r ? r[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim() : '';
    };
    items.push({
      title: get('title'),
      desc: get('description').slice(0, 350),
      link: get('link'),
      date: get('pubDate'),
    });
  }
  return items;
}

async function fetchGamingRSS(game: string, timeoutMs = 2400): Promise<ScrapeBlock | null> {
  const cached = omniCacheGet('rss', game);
  if (cached) return cached;

  // Whole-word match on every name the game goes by: headlines say "GTA VI"
  // or "Grand Theft Auto 6" as often as "GTA 6", and matching only what the
  // player typed dropped those articles. Whole words keep "dota" out of "idiot".
  const matchRx = aliasRegex(game);

  try {
    const results = await Promise.allSettled(
      GAMING_RSS_FEEDS.map(async f => {
        const res = await fetchWithTimeout(f.url, {
          headers: { 'User-Agent': OMNI_USER_AGENT, 'Accept': 'application/rss+xml, application/xml, text/xml' },
        }, timeoutMs);
        if (!res.ok) return null;
        const xml = await res.text();
        const items = parseRSSItems(xml, 12);
        const matches = items.filter(it => matchRx.test(it.title) || matchRx.test(it.desc));
        return matches.length > 0 ? { feed: f.name, items: matches.slice(0, 3) } : null;
      })
    );

    const hits = results
      .filter(r => r.status === 'fulfilled' && r.value)
      .map((r: any) => r.value);

    if (hits.length === 0) return null;

    const formatted = hits.map(h =>
      h.items.map((it: any) =>
        `📰 [${h.feed}] **${it.title}** (${it.date.slice(0, 16)})\n  ${it.desc}\n  🔗 ${it.link}`
      ).join('\n\n')
    ).join('\n\n');

    const text = `Gaming news mentioning **${game}** across IGN/Polygon/Eurogamer/PCGamer/GameSpot:\n\n${formatted}`;
    const block: ScrapeBlock = {
      text, score: 5, source: 'rss',
      links: hits.map(h => ({ source: 'rss', title: h.items[0].title, url: h.items[0].link, date: h.items[0].date })),
    };
    omniCacheSet('rss', game, block);
    return block;
  } catch (e: any) {
    console.warn(`[OMNI] rss failed for "${game}": ${e.message}`);
    return null;
  }
}

// ─── Supercell official APIs (Clash Royale, Clash of Clans, Brawl Stars) ───
async function fetchSupercellAPI(game: string, timeoutMs = 2600): Promise<ScrapeBlock | null> {
  const lower = game.toLowerCase();

  if (lower.includes('clash royale')) {
    const key = Deno.env.get('CLASH_ROYALE_API_KEY');
    if (!key) return null;
    const cached = omniCacheGet('supercell-cr', 'cards');
    if (cached) return cached;
    try {
      const res = await fetchWithTimeout('https://api.clashroyale.com/v1/cards', {
        headers: { 'Authorization': `Bearer ${key}`, 'Accept': 'application/json' },
      }, timeoutMs);
      if (!res.ok) {
        console.warn(`[OMNI] Supercell CR returned ${res.status}`);
        return null;
      }
      const data = await res.json();
      const cards = data?.items || [];
      // Group by rarity — Supercell uses 'champion' for Heroes-tier cards
      const heroes = cards.filter((c: any) => /champion|hero/i.test(c.rarity || ''));
      const recent = cards.slice(-15); // last entries are usually newest

      // Surface notable single-card hits if user query implied them
      const notableNames = ['mini p.e.k.k.a', 'mini pekka', 'p.e.k.k.a', 'pekka', 'mega knight', 'electro giant'];
      const notable = cards.filter((c: any) =>
        notableNames.some(n => (c.name || '').toLowerCase().includes(n.replace(/\./g, '').toLowerCase()))
      );

      const text = `**OFFICIAL Supercell Clash Royale Card Roster** (live from api.clashroyale.com — CANONICAL DATA):\n\n` +
        `Total cards in roster: ${cards.length}\n` +
        (heroes.length > 0
          ? `**Heroes/Champion-tier cards** (the Heroes feature added in 2024 — these are real cards):\n${heroes.map((c: any) => `- **${c.name}** (rarity: ${c.rarity}, elixir: ${c.elixirCost ?? '?'}, id: ${c.id ?? '?'})`).join('\n')}\n\n`
          : `Champion/Hero tier cards: query did not return them in this slice — check the full /cards endpoint.\n\n`) +
        (notable.length > 0
          ? `**Notable cards relevant to query** (these EXIST per the live roster):\n${notable.map((c: any) => `- **${c.name}** (rarity: ${c.rarity}, elixir: ${c.elixirCost ?? '?'})`).join('\n')}\n\n`
          : '') +
        `**Most-recently-listed cards** (often newest from current season):\n` +
        recent.map((c: any) => `- **${c.name}** — rarity: ${c.rarity}, elixir: ${c.elixirCost ?? '?'}`).join('\n') +
        `\n\n⚠️ This data is CANONICAL. If a card or rarity appears in this list, it EXISTS in Clash Royale RIGHT NOW. Do NOT deny any card or feature confirmed by this block — even if your training data predates the Heroes update of 2024.`;
      const block: ScrapeBlock = { text, score: 10, source: 'supercell-api' };
      omniCacheSet('supercell-cr', 'cards', block);
      return block;
    } catch (e: any) {
      console.warn(`[OMNI] Supercell CR failed: ${e.message}`);
      return null;
    }
  }

  if (lower.includes('clash of clans')) {
    const key = Deno.env.get('CLASH_OF_CLANS_API_KEY');
    if (!key) return null;
    // Future: hit /troops or /spells endpoints
    return null;
  }

  if (lower.includes('brawl stars')) {
    const key = Deno.env.get('BRAWL_STARS_API_KEY');
    if (!key) return null;
    const cached = omniCacheGet('supercell-bs', 'brawlers');
    if (cached) return cached;
    try {
      const res = await fetchWithTimeout('https://api.brawlstars.com/v1/brawlers', {
        headers: { 'Authorization': `Bearer ${key}`, 'Accept': 'application/json' },
      }, timeoutMs);
      if (!res.ok) return null;
      const data = await res.json();
      const brawlers = data?.items || [];
      const text = `**OFFICIAL Brawl Stars Brawler Roster** (live):\nTotal brawlers: ${brawlers.length}\n` +
        brawlers.slice(-10).map((b: any) => `- **${b.name}**`).join('\n');
      const block: ScrapeBlock = { text, score: 10, source: 'supercell-api' };
      omniCacheSet('supercell-bs', 'brawlers', block);
      return block;
    } catch (e: any) {
      console.warn(`[OMNI] Supercell BS failed: ${e.message}`);
      return null;
    }
  }

  return null;
}

// ─── Web Search as Omni source ────────────────────────────────────────────
async function fetchWebSearchForGame(game: string, prompt: string, timeoutMs = 3000, recent = false): Promise<ScrapeBlock | null> {
  // Keyed on the recency mode too: a "latest news" search filtered to recent
  // months and an unfiltered one are different research.
  const cacheKey = `${game}|${recent ? 'recent' : 'any'}`;
  const cached = omniCacheGet('web-search-omni', cacheKey);
  if (cached) return cached;

  try {
    const { multiWebSearch } = await import('./webSearch.ts');
    const now = new Date();
    const currentYear = now.getFullYear();
    const month = now.toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });
    // The full title (headlines say "Grand Theft Auto VI", not "gta 6"), and
    // for a recency question the current month, so launch-week coverage
    // outranks the year of previews before it.
    const title = canonicalTitle(game);
    const query = recent
      ? `${title} news ${month} ${currentYear}`
      : `${title} latest news update ${currentYear}`;
    // `timeoutMs` was accepted and then never used: multiWebSearch fans out to
    // five search backends under Promise.allSettled with no deadline of its
    // own, so this call ran unbounded and measured 8.6-9.5s in production —
    // single-handedly blowing omniScrape's whole budget and starving every
    // other source. Enforce the deadline here, where the parameter is declared.
    const hits = await Promise.race([
      multiWebSearch(query, 6, recent),
      new Promise<null>(resolve => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (!hits) {
      console.warn(`[OMNI] web-search timed out after ${timeoutMs}ms for "${game}"`);
      return null;
    }
    if (hits.length === 0) return null;

    // Newest first, each with its date. Without the dates the model could not
    // tell a launch-day report from a preview written a year earlier, and it
    // repeated whichever it read first.
    const dated = hits.map((h, i) => ({ h, i, t: Date.parse(normalizeHitDate(h.publishedISO) || '') }));
    dated.sort((a, b) => (isNaN(b.t) ? -Infinity : b.t) - (isNaN(a.t) ? -Infinity : a.t) || a.i - b.i);
    // Bulleted, not numbered: [1]…[4] belong to PULSE's blocks, and two sets of
    // the same numbers made a citation point at either.
    const formatted = dated.slice(0, 5).map(({ h }) => {
      const age = ageLabel(normalizeHitDate(h.publishedISO));
      return `- ${age ? `(${age}) ` : '(undated) '}**${h.title}**\n  ${h.snippet}\n  🔗 ${h.url}`;
    }).join('\n\n');

    const text = `Web search results for **${game}** (live from Google/Serper/SearXNG — ${now.toISOString().slice(0, 10)}; newest first, undated last):\n\n${formatted}`;
    const block: ScrapeBlock = {
      text, score: 7, source: 'web-search',
      links: dated.slice(0, 3).map(({ h }) => ({ source: 'web-search', title: h.title, url: h.url, date: normalizeHitDate(h.publishedISO) })),
    };
    omniCacheSet('web-search-omni', cacheKey, block);
    return block;
  } catch (e: any) {
    console.warn(`[OMNI] web-search-omni failed for "${game}": ${e.message}`);
    return null;
  }
}

// ─── ORCHESTRATOR ──────────────────────────────────────────────────────────

// Reduces a question to a searchable subject when no game name was detected.
// Deliberately conservative: strips interrogatives and filler, and bails on
// anything too short to be a meaningful query.


async function omniScrape(
  game: string | null, _prompt: string, totalBudgetMs = 3000, skipWebSearch = false,
  opts: {
    /** Resolves once the lead search has enough to answer from. */
    enough?: Promise<unknown>;
    /** Called as each source lands, so the reader can watch it happen. */
    onBlock?: (b: ScrapeBlock) => void;
  } = {},
): Promise<ScrapeBlock[]> {
  // Previously this returned [] whenever detection failed, which meant a title
  // the allowlist and extractor both missed got NO live context at all — the
  // exact case where training data is least trustworthy. Fall back to querying
  // the user's own words so a brand-new game is still researched.
  const subject = game || promptSubject(_prompt);
  if (!subject) return [];
  const named = !!game;
  console.log(`[OMNI] Starting omni-scrape subject="${subject}" (${named ? 'detected' : 'from prompt'}) budget=${totalBudgetMs}ms`);

  // Each source writes here the moment it lands, so a budget overrun keeps
  // whatever already arrived.
  //
  // This used to `resolve([])` on timeout while logging "returning partial
  // results" — it discarded everything, finished sources included. Combined
  // with fetchWebSearchForGame's own 3000ms timeout equalling the entire
  // default budget, the race was unwinnable: measured against production, the
  // full fan-out takes 8.6-9.5s, so the 3000ms pipeline budget expired every
  // single time and EVERY answer silently fell back to hedged training data
  // ("live sources didn't pull through"). PULSE was dead in production while
  // testing green in isolation, because /omni-test passes 5000ms.
  const landed: ScrapeBlock[] = [];
  const collect = (p: Promise<ScrapeBlock | null>) =>
    p.then(b => {
      if (!b) return;
      const block = { ...b, subject };
      landed.push(block);
      opts.onBlock?.(block);
    }).catch(() => {});

  // Sources keyed on an exact game name (Supercell, Steam, YouTube channel
  // lookups) only make sense for a confirmed title; web search and Wikipedia
  // work fine on a raw phrase, so they still run when detection failed.
  //
  // Web search is given the smaller of its own default and what is actually
  // left of the budget, so one slow source can no longer eat the whole window.
  const webSearchMs = Math.max(2000, Math.min(5000, totalBudgetMs - 1500));
  // Recency questions ("is it out?", "latest patch") get the recency-filtered
  // search; evergreen ones keep the full index, where the best guides live.
  const recent = detectTemporal(_prompt).isTemporal;
  const allFetches = Promise.all(
    named
      ? [
          collect(fetchSupercellAPI(subject)),
          collect(fetchWikipedia(subject)),
          collect(fetchSteamNews(subject)),
          collect(fetchGamingRSS(subject)),
          ...(skipWebSearch ? [] : [collect(fetchWebSearchForGame(subject, _prompt, webSearchMs, recent))]),
        ]
      : [
          collect(fetchWikipedia(subject)),
          collect(fetchWebSearchForGame(subject, _prompt, webSearchMs, recent)),
        ]
  );

  const why = await settleWithGrace(allFetches, opts.enough ?? new Promise(() => {}), OMNI_GRACE_MS, totalBudgetMs);
  if (why !== 'all') console.log(`[OMNI] stopped waiting (${why}) with ${landed.length} block(s)`);
  const results = landed.slice();

  console.log(`[OMNI] Returned ${results.length} blocks: ${results.map(b => `${b.source}(${b.score})`).join(', ')}`);
  return results;
}

// Retrieval deadlines (ms). Measured: the full fan-out takes 8-9 s at worst,
// but Wikipedia, Steam and the paid search APIs land in 1-3 s.
const PAID_BOT_TIERS = new Set(['pro', 'lifetime', 'server']);

const PULSE_BUDGET_MS = 4500;
// Game-from-screenshot pre-check: worth ~1-2 s, never worth 30.
const RESOLVER_TIMEOUT_MS = 8000;
// Vision second opinion: useful when it is quick, never worth a long wait.
const SECOND_OPINION_TIMEOUT_MS = 12_000;
const OMNI_BUDGET_MS = 4000;
// Once PULSE has its results, the slower side sources get this much longer.
const OMNI_GRACE_MS = 600;
const OMNI_BUDGET_DEEP_MS = 6000;
const OMNI_CONTEXT_CHARS = 3500;

/** Resolve with `fallback` if `p` has not settled within `ms`. */
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise<T>(resolve => {
    const t = setTimeout(() => resolve(fallback), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve(fallback); });
  });
}

// Sort by authority score desc, dedup by source, hard-cap total chars.
function rankAndCapContext(blocks: ScrapeBlock[], maxChars: number): ScrapeBlock[] {
  const seen = new Set<string>();
  const sorted = [...blocks].sort((a, b) => b.score - a.score);
  const out: ScrapeBlock[] = [];
  let total = 0;
  for (const b of sorted) {
    // Keyed on (source, subject), not source alone: in a two-game comparison
    // both titles legitimately produce a `wikipedia` block, and deduping on
    // the source name silently discarded one game's entire research.
    const key = `${b.source}|${b.subject ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (total + b.text.length > maxChars) {
      // Truncate to remaining budget if it's a high-score block; else skip
      const remaining = maxChars - total;
      if (remaining > 800 && b.score >= 7) {
        out.push({ ...b, text: b.text.slice(0, remaining - 50) + '\n…(truncated)' });
        total = maxChars;
      }
      continue;
    }
    out.push(b);
    total += b.text.length;
  }
  return out;
}

// ─── Vision Pass-1 game resolver ───────────────────────────────────────────
// Used ONLY when vision is active AND text didn't surface a known game.
async function resolveGameFromImage(geminiAi: any, attachments: any[], meshState: MeshStateT): Promise<string | null> {
  if (!attachments?.length) return null;
  const tinyPrompt = `Identify the video game from this screenshot. Reply ONLY with: "GAME: <name> | CONFIDENCE: high|medium|low". If unsure, GAME: unknown.`;

  // Try OpenRouter first — separate quota pool from native Gemini, so a cheap
  // identification pass here preserves the Gemini budget for the real answer.
  // A pre-check, so it gets a short leash: OpenRouter's free pool queues (up
  // to 80 s measured), and its 30 s provider timeout made this "quick" pass
  // cost more than the answer it was meant to speed up.
  const orProvider = PROVIDERS.OpenRouter ? { ...PROVIDERS.OpenRouter, timeoutMs: RESOLVER_TIMEOUT_MS } : null;
  const orVisionModel = 'google/gemma-4-31b-it:free';
  if (orProvider && Deno.env.get(orProvider.keyEnv) && !keyRejected(orProvider.name)) {
    try {
      const messages = buildOpenAIMessages('You identify video games from screenshots.', [], tinyPrompt, attachments, true);
      const txt = await callOpenAICompat(orProvider, orVisionModel, messages, {
        maxTokens: 60, temperature: 0.1,
      });
      const m = txt.match(/GAME:\s*([^|\n]+?)\s*\|\s*CONFIDENCE:\s*(high|medium|low)/i);
      if (m && m[1].trim().toLowerCase() !== 'unknown' && m[2].toLowerCase() !== 'low') {
        console.log(`[GAME-RESOLVER] OR/${orVisionModel} → "${m[1].trim()}" (${m[2]})`);
        return m[1].trim().toLowerCase();
      }
    } catch (e: any) {
      console.warn(`[GAME-RESOLVER] OR pass-1 failed: ${e.message}`);
      noteKeyRejected(orProvider.name, e.message || '');
    }
  }

  // Fallback: native Gemini Flash.
  // Previously hardcoded to 'gemini-2.0-flash', a model already confirmed
  // retired upstream (see meshRouter.ts) — every call here was a guaranteed
  // 404, and it failed silently into `return null` with only a console.warn.
  // Route through the same state-aware candidate list as the main answer
  // path instead of a second, independently-rotting hardcoded id.
  if (geminiAi) {
    const candidates = planGeminiRoute(meshState);
    for (const { id: model } of candidates.slice(0, 2)) {   // quick pass — don't exhaust every candidate on a pre-check
      try {
        const contents = buildGeminiContents([], tinyPrompt, attachments);
        const result = await geminiGenerate(geminiAi, {
          model,
          contents,
          config: { temperature: 0.1, ...geminiBudget(model, 60, false) },
        }, RESOLVER_TIMEOUT_MS);
        const txt = result?.text || '';
        const m = txt.match(/GAME:\s*([^|\n]+?)\s*\|\s*CONFIDENCE:\s*(high|medium|low)/i);
        recordUsage('Gemini', model);
        if (m && m[1].trim().toLowerCase() !== 'unknown' && m[2].toLowerCase() !== 'low') {
          console.log(`[GAME-RESOLVER] Gemini/${model} → "${m[1].trim()}" (${m[2]})`);
          return m[1].trim().toLowerCase();
        }
        return null;   // model answered, just didn't recognise the game — no point trying another id
      } catch (e: any) {
        const msg = (e.message || String(e)).toLowerCase();
        console.warn(`[GAME-RESOLVER] Gemini/${model} pass-1 failed: ${e.message}`);
        recordUsage('Gemini', model, 0, 0, true);
        if (msg.includes('429') || msg.includes('quota') || isGeminiBusy(msg)) noteLocalFailure('Gemini', model);
        // else: try the next candidate (e.g. a retired/unknown id)
      }
    }
  }
  return null;
}

// Format ScrapeBlocks into the labelled context blocks the system prompt expects.
function omniBlocksToContextStrings(blocks: ScrapeBlock[]): string[] {
  const labels: Record<string, string> = {
    'supercell-api': '=== OFFICIAL API INTEL (canonical, current — overrides ALL training data) ===',
    'wikipedia': '=== WIKIPEDIA INTEL (live revision — usually fresher than Fandom for AAA games) ===',
    'steam-news': '=== STEAM NEWS INTEL (latest patches & dev posts from Steam) ===',
    'youtube': '=== YOUTUBE RECENT-UPLOADS INTEL (creators often cover patches before news sites) ===',
    'rss': '=== GAMING NEWS INTEL (IGN/Polygon/Eurogamer/PCGamer/GameSpot) ===',
    'web-search': '=== WEB SEARCH INTEL (live Google/Serper search results — FRESH DATA, trust this) ===',
  };
  const closeLabels: Record<string, string> = {
    'supercell-api': '=== END OFFICIAL API INTEL ===',
    'wikipedia': '=== END WIKIPEDIA INTEL ===',
    'steam-news': '=== END STEAM NEWS INTEL ===',
    'youtube': '=== END YOUTUBE INTEL ===',
    'rss': '=== END GAMING NEWS INTEL ===',
    'web-search': '=== END WEB SEARCH INTEL ===',
  };
  return blocks.map(b => {
    const open = labels[b.source] || `=== ${b.source.toUpperCase()} INTEL ===`;
    const close = closeLabels[b.source] || `=== END ${b.source.toUpperCase()} INTEL ===`;
    // Name the game each block is about. In a comparison the model receives two
    // blocks under the identical "WIKIPEDIA INTEL" header, and it read that as
    // one body of research about the game it had already fixed on — then told
    // the user the OTHER title, whose block it was holding, did not exist.
    // The subject tag makes the association impossible to miss.
    const tag = b.subject ? ` — SUBJECT: ${b.subject}` : '';
    const header = tag ? open.replace(/ ===$/, `${tag} ===`) : open;
    return `${header}\n${b.text}\n${close}`;
  });
}

// ═══════════════════════════════════════════════════════════════════════════
//  NEURAL MESH v3 — execution
// ───────────────────────────────────────────────────────────────────────────
//  Routing decisions live in meshRouter.planRoute(); this function only
//  executes the plan and reports outcomes back to the shared health table so
//  the NEXT request (in any isolate) can skip what is currently broken.
//
//  Ordering:
//    • vision  → Gemini first (strongest free vision model, and it preserves
//                the 50/day OpenRouter vision allowance), then the planned
//                OpenAI-compatible vision models.
//    • text    → planned mesh first (Groq is faster and effectively unmetered),
//                Gemini held in reserve as the final safety net.
// ═══════════════════════════════════════════════════════════════════════════

// Text answers used to run at 0.72 for voice; at that heat the free models
// filled gaps with plausible inventions (item names, boss order). 0.5 keeps
// the voice and cuts the guessing. A missables list is a factual checklist
// where an invented reward is the failure, so it runs cooler still.
function textTemperature(rawPrompt?: string): number {
  return isMissablesQuestion(rawPrompt || '') ? 0.3 : 0.5;
}

// Output budget by question size. Groq's free tier counts max_tokens against
// its tokens-per-minute ceiling up front, so asking for 2400 on every turn
// pushed ordinary requests over it and got them rejected (HTTP 413).
function answerTokens(complexity: 'simple' | 'medium' | 'deep'): number {
  return complexity === 'simple' ? 1100 : complexity === 'medium' ? 1500 : 2000;
}

// Vision answers no longer print their STEP 1-3 working (see
// VISION_GODMODE_INSTRUCTION), so they need about half the old 3500.
const VISION_MAX_TOKENS = 1800;

// When the server tells the client "Thinking in depth" on its own (no known
// slow route): only once nothing has streamed for this long.
const DEEP_STAGE_AFTER_MS = 15_000;

// How long a text model may stay silent before the next one is tried. The
// prompt ones start in under 2 s; careful (deep) turns get 15 s to think.
const FIRST_TOKEN_MS = 9_000;

// ── Gemini deadlines ───────────────────────────────────────────────────────
// No Gemini call had a timeout. One image turn on 2026-11-05 streamed nothing
// for ~150 s until the platform killed the function. A silent model now gives
// way to the next one.
const GEMINI_FIRST_TOKEN_MS = 15_000;
const GEMINI_FIRST_TOKEN_MS_VISION = 12_000;   // a healthy model starts in ~3-6 s; a silent one rarely recovers
const GEMINI_STREAM_MS = 60_000;
const GEMINI_CALL_MS = 30_000;
const GEMINI_CALL_MS_VISION = 45_000;

/** maxOutputTokens + thinkingConfig for one Gemini call. See geminiThinking(). */
function geminiBudget(model: string, answerBudget: number, careful: boolean) {
  const t = geminiThinking(model, careful ? 'careful' : 'light');
  return {
    maxOutputTokens: answerBudget + t.extraTokens,
    ...(t.config ? { thinkingConfig: t.config } : {}),
  };
}

/** Overloaded or timed out: worth a short cooldown, not an immediate retry. */
function isGeminiBusy(msg: string): boolean {
  return /\b503\b|high demand|overloaded|unavailable|timeout|deadline/i.test(msg);
}

/** "Request too large" for the provider's tokens-per-minute ceiling: about this request, not the model. */
function isTooLarge(raw: string): boolean {
  // A 429 that mentions tokens-per-minute is different: the request fits, but
  // THIS model's minute is used up. Groq meters TPM per model, so its sibling
  // models can still answer. Treating it as "too large" wrote off all of Groq
  // after one busy model (seen locally 2026-11-05: qwen3.8 429 → straight to
  // OpenRouter's 10 s queue, skipping both gpt-oss models).
  if (/HTTP_429/.test(raw)) return false;
  return /HTTP_413|request too large|tokens per minute|\bTPM\b|context_length|maximum context/i.test(raw);
}

async function runGeminiAttempt(opts: {
  geminiAi: any;
  systemInstruction: string;
  chatHistory: any[];
  userPrompt: string;
  attachments: any[];
  hasVision: boolean;
  errors: string[];
  meshState: MeshStateT;
  rawPrompt?: string;
  complexity?: 'simple' | 'medium' | 'deep';
}): Promise<MeshResult | null> {
  if (!opts.geminiAi) return null;

  // State-aware order: skips any model already past its daily cap instead of
  // paying a guaranteed-fail round trip to find out, and puts whichever model
  // has the most headroom LEFT today first — see meshRouter.ts for why
  // cycling across ids actually multiplies the free daily budget here.
  const models = planGeminiRoute(opts.meshState).map((c: GeminiCandidate) => c.id);
  if (models.length === 0) {
    console.warn('[MESH] All Gemini candidates are past today\'s cap — skipping Gemini entirely');
    return null;
  }
  let contents = buildGeminiContents(opts.chatHistory, opts.userPrompt, opts.attachments);
  let mimeRetryUsed = false;

  for (const model of models) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`[MESH] Gemini → ${model} (attempt ${attempt})`);
        // Deep text questions get a little thinking. Vision does not: the
        // checklist in VISION_GODMODE_INSTRUCTION already structures the look,
        // and with "low" thinking, flash-lite sat silent for 25 s on a
        // screenshot (local run, 2026-11-05) where "minimal" answered in ~6 s.
        const careful = !opts.hasVision && opts.complexity === 'deep';
        const result = await geminiGenerate(opts.geminiAi, {
          model,
          contents,
          config: {
            systemInstruction: opts.systemInstruction,
            // Vision runs cold: the zero-hallucination protocol does not
            // tolerate creative padding.
            temperature: opts.hasVision ? 0.15 : textTemperature(opts.rawPrompt),
            ...geminiBudget(model, opts.hasVision ? VISION_MAX_TOKENS : answerTokens(opts.complexity ?? 'medium'), careful),
          },
        }, opts.hasVision ? GEMINI_CALL_MS_VISION : GEMINI_CALL_MS);
        const text = stripReasoning(result?.text || '');
        const finish = result?.candidates?.[0]?.finishReason;
        if (text && finish === 'MAX_TOKENS' && text.length < MAX_TOKENS_MIN_CHARS) throw new Error('MAX_TOKENS_SHORT: thinking used the answer budget');
        if (text && looksLikeLeakedPlan(text)) throw new Error('LEAKED_PLAN: model wrote its drafting notes as the answer');
        if (text) {
          console.log(`[MESH] ✓ Gemini/${model}`);
          reportProvider('Gemini', model, true);
          recordUsage('Gemini', model);
          return { text, provider: 'Gemini', model };
        }
        throw new Error('EMPTY_RESPONSE');
      } catch (e: any) {
        const raw = e.message || String(e);
        const msg = raw.toLowerCase();
        opts.errors.push(`Gemini/${model}#${attempt}: ${msg.slice(0, 100)}`);
        console.warn(`[MESH] ✗ Gemini/${model} (try ${attempt}): ${msg.slice(0, 150)}`);

        const status = /\b(429|503|500|404|400|401)\b/.exec(msg)?.[1];
        reportProvider('Gemini', model, false, status ? parseInt(status, 10) : undefined, raw);
        recordUsage('Gemini', model, 0, 0, true);

        // Retired / unknown model id — no retry will fix it.
        if (msg.includes('404') || msg.includes('not found') || msg.includes('not supported')) break;
        // Bad output from this model: the next model, not the same one again.
        if (msg.includes('leaked_plan') || msg.includes('max_tokens_short')) break;
        // Overloaded ("503 high demand") or hung: retrying the same id
        // straight away fails the same way and costs another 3-12 s. Cool it
        // down so the next turn starts on a healthy model instead.
        if (isGeminiBusy(msg)) { noteLocalFailure('Gemini', model); break; }

        // One-shot MIME normalization retry for legacy attachment types.
        if ((msg.includes('400') || msg.includes('invalid') || msg.includes('unsupported'))
            && attempt === 1 && !mimeRetryUsed && opts.attachments?.length > 0) {
          mimeRetryUsed = true;
          console.log('[MESH] Retrying Gemini with attachments normalized to image/jpeg');
          contents = buildGeminiContents(opts.chatHistory, opts.userPrompt, normalizeAttachmentsToJpeg(opts.attachments));
          continue;
        }
        if (msg.includes('400') || msg.includes('invalid')) break;

        if (msg.includes('429') || msg.includes('quota') || msg.includes('rate')) {
          // Quota is spent on THIS model specifically — cool down that exact
          // id, not a hardcoded 'vision' bucket that silently blocked every
          // other Gemini model (text and vision alike) after any one 429.
          noteLocalFailure('Gemini', model);
          break;
        }
        if (attempt < 2) await new Promise(r => setTimeout(r, 900));
      }
    }
  }
  return null;
}

async function runPlannedMesh(opts: {
  route: ReturnType<typeof planRoute>;
  systemInstruction: string;
  chatHistory: any[];
  userPrompt: string;
  attachments: any[];
  hasVision: boolean;
  errors: string[];
  rawPrompt?: string;
  complexity?: 'simple' | 'medium' | 'deep';
}): Promise<MeshResult | null> {
  const deadProviders = new Set<string>();

  for (const { provider, model, reason } of opts.route) {
    if (!provider) continue;
    if (deadProviders.has(provider.name) || keyRejected(provider.name)) continue;

    const messages = buildOpenAIMessages(
      opts.systemInstruction,
      opts.chatHistory,
      opts.userPrompt,
      opts.attachments,
      model.vision,
    );

    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        console.log(`[MESH] ${provider.name} → ${model.id} (${reason}, attempt ${attempt})`);
        const text = await callOpenAICompat(provider, model.id, messages, {
          temperature: textTemperature(opts.rawPrompt),
          maxTokens: opts.hasVision ? VISION_MAX_TOKENS : answerTokens(opts.complexity ?? 'medium'),
        });
        console.log(`[MESH] ✓ ${provider.name}/${model.id}`);
        reportProvider(provider.name, model.id, true);
        recordUsage(provider.name, model.id);
        return { text, provider: provider.name, model: model.id };
      } catch (err: any) {
        const raw = err.message || String(err);
        opts.errors.push(`${provider.name}/${model.id}#${attempt}: ${raw.slice(0, 120)}`);
        console.warn(`[MESH] ✗ ${provider.name}/${model.id} (try ${attempt}): ${raw.slice(0, 200)}`);
        // Too large for this provider's per-minute ceiling — see runNeuralMeshStreaming.
        if (isTooLarge(raw)) { deadProviders.add(provider.name); break; }

        const status = /HTTP_(\d{3})/.exec(raw)?.[1];
        const code = status ? parseInt(status, 10) : undefined;
        reportProvider(provider.name, model.id, false, code, raw);
        recordUsage(provider.name, model.id, 0, 0, true);
        noteLocalFailure(provider.name, model.id);

        // A bad key or a suspended account kills the whole provider, not just
        // this model — stop wasting attempts on its siblings.
        if (isProviderFatal(raw) || code === 402) {
          noteKeyRejected(provider.name, raw);
          deadProviders.add(provider.name);
          break;
        }
        // A retired model id returns 404/400; siblings may still be fine.
        if (code === 404 || code === 400) break;
        // Rate-limited: this model's minute is spent, retrying it 0.8 s later
        // fails the same way. Its siblings have their own limits.
        if (code === 429) break;
        if (!isRetryable(raw)) break;
        if (attempt < 2) await new Promise(r => setTimeout(r, 800 * attempt));
      }
    }
  }
  return null;
}

// Groq's compound systems run their own web search before answering. On a
// "what's new / latest / current" question that is a second, independent shot
// at recency: even when our own retrieval comes back thin, the model can go
// look. Returns null when agentic routing does not apply or the call fails,
// so the normal mesh still runs.
// Groq's compound systems reject oversized requests (HTTP 413) — the full
// BASE_SYSTEM is ~4.6k tokens before context blocks are appended, and the
// combined instruction blew the limit on every call.
//
// They also don't need it. Compound's job here is narrow: search the live web
// and report what it finds, accurately. The formatting spec, HUD knowledge and
// INTEL contracts are for the models that consume OUR retrieval. So it gets a
// compact prompt carrying only what changes the answer.
const AGENTIC_SYSTEM = `You are GameGuide-AI — a friend who knows an absurd amount about games and talks like a person, not a wiki.

Today is ${'${TODAY}'}. You can search the web; do it before answering anything about recent or current state.

ACCURACY RULES:
- NEVER say a game doesn't exist. Not recognising a title is a fact about you, not the game. Search for it.
- Never "correct" the user's game title to a different game you happen to know.
- If the user names a title, believe them and search for it.
- Cite what you found inline ("per the Steam page", "per IGN's review").
- If your search genuinely turns up nothing, say so plainly in one line and say what you'd need — do not pad with history about older games in the series.
- Give real numbers and dates when you have them. Never invent them.

VOICE: Talk like a gamer. Contractions, opinions, no corporate filler. Skip "Great question!". Use markdown where it helps (a table for comparisons, steps for troubleshooting) but don't over-format a short answer.`;

// A model id Groq no longer serves (HTTP 404 "does not exist or you do not
// have access") fails identically on every request, adding a wasted round
// trip before the real mesh even starts. Seen live: groq/compound-mini began
// returning 404. After one such answer, agentic routing rests for a while
// instead of paying for the same failure on every recency question.
const AGENTIC_REST_MS = 6 * 60 * 60 * 1000;
let agenticRestUntil = 0;

async function tryAgentic(opts: {
  systemInstruction: string;
  chatHistory: any[];
  userPrompt: string;
  need: { vision: boolean; complexity: 'simple' | 'medium' | 'deep'; intent: string; temporal?: boolean };
  /** The question WITHOUT our injected context blocks. */
  rawPrompt?: string;
  errors: string[];
  onDelta?: (t: string) => void;
  onCommit?: (provider: string, model: string) => void;
}): Promise<MeshResult | null> {
  const mode = wantsAgentic(opts.need);
  if (!mode || Date.now() < agenticRestUntil) return null;
  const provider = PROVIDERS.Groq;
  const key = Deno.env.get(provider.keyEnv);
  if (!key) return null;
  const modelId = mode === 'deep' ? GROQ_AGENTIC.deep : GROQ_AGENTIC.fast;
  if (!modelId) return null;

  const system = AGENTIC_SYSTEM.replace("${TODAY}", new Date().toISOString().slice(0, 10));
  // Only the last few turns: compound re-derives context by searching, and a
  // long history is exactly what tipped these requests over the size limit.
  const trimmedHistory = (opts.chatHistory || []).slice(-4);
  const messages = buildOpenAIMessages(system, trimmedHistory, opts.rawPrompt || opts.userPrompt, [], false);
  try {
    console.log(`[AGENTIC] ${provider.name} → ${modelId} (${mode})`);
    if (opts.onDelta) {
      const text = await streamOpenAICompat(provider.endpoint, key, modelId, messages, {
        maxTokens: 2400,
        temperature: 0.6,
        // Tool calls happen server-side before the first token, so this needs
        // considerably more headroom than a plain completion.
        timeoutMs: 60_000,
        firstTokenMs: 25_000,
        extraHeaders: provider.extraHeaders,
        onDelta: opts.onDelta,
        onFirstToken: () => opts.onCommit?.(provider.name, modelId),
      });
      reportProvider(provider.name, modelId, true);
      recordUsage(provider.name, modelId);
      return { text, provider: provider.name, model: modelId };
    }
    const text = await callOpenAICompat(provider, modelId, messages, {
      maxTokens: 2400, temperature: 0.6,
    });
    reportProvider(provider.name, modelId, true);
    recordUsage(provider.name, modelId);
    console.log(`[AGENTIC] ✓ ${provider.name}/${modelId}`);
    return { text, provider: provider.name, model: modelId };
  } catch (e: any) {
    const raw = e.message || String(e);
    opts.errors.push(`agentic/${modelId}: ${raw.slice(0, 120)}`);
    console.warn(`[AGENTIC] ✗ ${modelId}: ${raw.slice(0, 160)}`);
    // (Was /HTTP_(d{3})/ — a lost backslash, so the status never parsed.)
    const status = /HTTP_(\d{3})/.exec(raw)?.[1];
    reportProvider(provider.name, modelId, false, status ? parseInt(status, 10) : undefined, raw);
    if (status === '404' || /does not exist|model_not_found|decommissioned/i.test(raw)) {
      agenticRestUntil = Date.now() + AGENTIC_REST_MS;
      console.warn(`[AGENTIC] ${modelId} is not served on this account — agentic routing off for 6h. Update GROQ_AGENTIC in meshRouter.ts.`);
    }
    return null;   // fall through to the normal mesh
  }
}

// ── Hydracept: paid last resort, and first for missables ───────────────────
// See hydracept.ts. Text turns only; returns null (never throws) so the mesh
// carries on exactly as it would without it.
// Paid tiers also get it first on deep questions: those are where the free
// models invent details, and a paying user is owed the careful answer.
function hydraceptPlan(need: { vision: boolean; complexity?: string; priority?: boolean }, rawPrompt?: string) {
  const cfg = need.vision ? null : hydraceptConfig();
  const missables = !!cfg && cfg.missablesFirst && isMissablesQuestion(rawPrompt || '');
  const priorityDeep = !!cfg && !!need.priority && need.complexity === 'deep';
  return { cfg, leads: missables || priorityDeep, why: missables ? 'missables' : 'priority, deep question' };
}

// Models that QUEUE (OpenRouter's free pool, measured at up to 80 s) are tried
// only after everything that answers promptly. This split used to apply to
// paying users only; for everyone else, a minute where Groq was rate-limited
// meant 30 s in that queue before Gemini was asked, and Gemini then started in
// 0.7 s (production, 2026-12-25).
function splitQueueing<T extends { model: { cost: number } }>(route: T[]) {
  return { now: route.filter(r => r.model.cost === 0), later: route.filter(r => r.model.cost !== 0) };
}

async function tryHydracept(
  cfg: NonNullable<ReturnType<typeof hydraceptConfig>>,
  opts: { systemInstruction: string; chatHistory: any[]; userPrompt: string; errors: string[]; why: string },
): Promise<MeshResult | null> {
  try {
    const messages = toHydraceptMessages(buildOpenAIMessages(opts.systemInstruction, opts.chatHistory, opts.userPrompt, [], false));
    console.log(`[MESH] Hydracept → ${HYDRACEPT_CAPABILITY} (${opts.why})`);
    const r = await callHydracept(cfg, messages, { maxTokens: 2048 });
    reportProvider('Hydracept', r.model, true);
    recordUsage('Hydracept', r.model);
    console.log(`[MESH] ✓ Hydracept/${r.model}${r.costUsd != null ? ` ($${r.costUsd.toFixed(5)})` : ''}`);
    return { text: r.text, provider: r.provider, model: r.model };
  } catch (e: any) {
    const raw = e?.message || String(e);
    opts.errors.push(`Hydracept: ${raw.slice(0, 120)}`);
    console.warn(`[MESH] ✗ Hydracept: ${raw.slice(0, 150)}`);
    const status = /HTTP_(\d{3})/.exec(raw)?.[1];
    reportProvider('Hydracept', HYDRACEPT_CAPABILITY, false, status ? parseInt(status, 10) : undefined, raw);
    return null;
  }
}

// ── Streaming variant ──────────────────────────────────────────────────────
// Same plan, same fallback order. A candidate that fails before its first
// token is simply skipped. One that is cut part-way (StreamCutError: dropped
// connection, Gemini RECITATION/SAFETY stop) has already put text on screen,
// so the client is sent a `reset` before the next candidate speaks — two
// answers glued together would contradict each other. If nothing better
// arrives, the longest cut answer is returned, marked as cut off.
async function runNeuralMeshStreaming(opts: {
  systemInstruction: string;
  chatHistory: any[];
  userPrompt: string;
  attachments: any[];
  geminiAi: any;
  profile: QueryProfile;
  meshState: MeshStateT;
  /** Original question, before INTEL blocks were appended. */
  rawPrompt?: string;
  onDelta: (t: string) => void;
  onCommit: (provider: string, model: string) => void;
  /** Clear whatever this turn has shown so far (a cut answer). */
  onReset?: () => void;
  /** Tell the reader this turn is taking the slow, careful path. */
  onDeep?: () => void;
  /** Epoch ms after which no new candidate is started (whole-turn budget). */
  deadlineAt?: number;
}): Promise<MeshResult> {
  const errors: string[] = [];
  // "Thinking in depth" — said once, either because the route is known to be
  // slow (deep question, verified missables list, live search) or because
  // nothing has started streaming after a while of fallbacks. The timer used
  // to be 6 s, and retrieval alone takes 3-7 s, so nearly every turn (even
  // "what can you do") was labelled deep. Now it only fires when a turn is
  // genuinely stuck.
  let saidDeep = false;
  const sayDeep = () => { if (!saidDeep) { saidDeep = true; opts.onDeep?.(); } };
  let committed = false;
  const deepTimer = setTimeout(() => { if (!committed) sayDeep(); }, DEEP_STAGE_AFTER_MS);
  const pastDeadline = () => !!opts.deadlineAt && Date.now() > opts.deadlineAt;
  const onCommit = (provider: string, model: string) => {
    committed = true;
    clearTimeout(deepTimer);
    opts.onCommit(provider, model);
  };
  const need = {
    vision: opts.profile.hasVision,
    complexity: opts.profile.complexity,
    intent: opts.profile.intent,
    temporal: opts.profile.temporal,
    priority: opts.profile.priority,
  };
  const catalog = await getDiscoveredModels(buildRegistry());
  const route = planRoute(need, opts.meshState, buildRegistry(), catalog.models);

  let shown = false;
  let bestPartial: MeshResult | null = null;
  const onDelta = (t: string) => { shown = true; opts.onDelta(t); };
  const clearShown = () => { if (shown) { opts.onReset?.(); shown = false; } };
  const recover = (e: unknown, provider: string, model: string) => {
    clearShown();
    // A leaked drafting plan, or a reply the thinking budget cut short, is not
    // worth keeping even as a last resort.
    const unusable = e instanceof StreamCutError && (e.reason === 'leaked_plan' || e.reason === 'max_tokens');
    if (e instanceof StreamCutError && !unusable && e.partial.trim()
      && (!bestPartial || e.partial.length > bestPartial.text.length)) {
      bestPartial = { text: e.partial, provider, model };
    }
  };
  const visionCfg = need.vision
    ? { temperature: 0.15, maxTokens: VISION_MAX_TOKENS }
    : { temperature: textTemperature(opts.rawPrompt), maxTokens: answerTokens(need.complexity) };
  const careful = !need.vision && need.complexity === 'deep';   // see runGeminiAttempt

  const tryGemini = async (): Promise<MeshResult | null> => {
    if (!opts.geminiAi) return null;
    // Same state-aware ordering as the non-streaming path: skip models
    // already past today's cap, try whichever has the most headroom left
    // first. Vision and text draw from the same pool — see meshRouter.ts.
    const models = planGeminiRoute(opts.meshState).map((c: GeminiCandidate) => c.id);
    if (models.length === 0) {
      console.warn('[MESH-STREAM] All Gemini candidates are past today\'s cap — skipping Gemini entirely');
      return null;
    }
    const contents = buildGeminiContents(opts.chatHistory, opts.userPrompt, opts.attachments);
    for (const model of models) {
      if (pastDeadline()) { errors.push('turn deadline reached'); break; }
      try {
        // Logged before the call: the hung 2026-11-05 turn left no trace of
        // which model it was waiting on.
        console.log(`[MESH-STREAM] Gemini → ${model}`);
        const budget = geminiBudget(model, visionCfg.maxTokens, careful);
        let truncated = false;
        const text = await streamGemini(opts.geminiAi, model, contents, opts.systemInstruction, {
          onTruncated: () => { truncated = true; },
          temperature: visionCfg.temperature,
          maxOutputTokens: budget.maxOutputTokens,
          thinkingConfig: budget.thinkingConfig,
          firstTokenMs: need.vision ? GEMINI_FIRST_TOKEN_MS_VISION : GEMINI_FIRST_TOKEN_MS,
          timeoutMs: GEMINI_STREAM_MS,
          onDelta,
          onFirstToken: () => onCommit('Gemini', model),
        });
        reportProvider('Gemini', model, true);
        recordUsage('Gemini', model);
        return { text, provider: 'Gemini', model, truncated };
      } catch (e: any) {
        recover(e, 'Gemini', model);
        const raw = e.message || String(e);
        errors.push(`Gemini/${model}: ${raw.slice(0, 120)}`);
        console.warn(`[MESH-STREAM] ✗ Gemini/${model}: ${raw.slice(0, 150)}`);
        const status = /\b(429|503|500|404|400)\b/.exec(raw)?.[1];
        reportProvider('Gemini', model, false, status ? parseInt(status, 10) : undefined, raw);
        recordUsage('Gemini', model, 0, 0, true);
        if (raw.toLowerCase().includes('429') || raw.toLowerCase().includes('quota') || isGeminiBusy(raw)) {
          // Fast local echo so a follow-up request in the same burst does not
          // re-pay a guaranteed-fail round trip before the DB write lands.
          // 503 "high demand" and timeouts count too: they took 3-12 s each
          // to fail in prod, and nothing stopped the next turn retrying them.
          noteLocalFailure('Gemini', model);
        }
      }
    }
    return null;
  };

  const tryMesh = async (list = route): Promise<MeshResult | null> => {
    const dead = new Set<string>();
    for (const { provider, model, reason } of list) {
      if (pastDeadline()) { errors.push('turn deadline reached'); break; }
      if (!provider || dead.has(provider.name) || keyRejected(provider.name)) continue;
      const key = Deno.env.get(provider.keyEnv);
      if (!key) continue;

      const messages = buildOpenAIMessages(
        opts.systemInstruction, opts.chatHistory, opts.userPrompt, opts.attachments, model.vision,
      );
      try {
        console.log(`[MESH-STREAM] ${provider.name} → ${model.id} (${reason})`);
        let truncated = false;
        const text = await streamOpenAICompat(provider.endpoint, key, model.id, messages, {
          maxTokens: visionCfg.maxTokens,
          temperature: visionCfg.temperature,
          timeoutMs: provider.timeoutMs + 20_000,   // streams legitimately run longer
          firstTokenMs: careful ? 15_000 : FIRST_TOKEN_MS,
          extraHeaders: provider.extraHeaders,
          onDelta,
          onTruncated: () => { truncated = true; },
          onFirstToken: () => onCommit(provider.name, model.id),
        });
        reportProvider(provider.name, model.id, true);
        recordUsage(provider.name, model.id);
        return { text, provider: provider.name, model: model.id, truncated };
      } catch (e: any) {
        recover(e, provider.name, model.id);
        const raw = e.message || String(e);
        errors.push(`${provider.name}/${model.id}: ${raw.slice(0, 120)}`);
        console.warn(`[MESH-STREAM] ✗ ${provider.name}/${model.id}: ${raw.slice(0, 180)}`);
        // Too large for this provider's per-minute ceiling: the model is
        // fine, this request is not — so no cooldown, but its siblings share
        // the same ceiling and would refuse it too.
        if (isTooLarge(raw)) { dead.add(provider.name); continue; }
        const status = /HTTP_(\d{3})/.exec(raw)?.[1];
        reportProvider(provider.name, model.id, false, status ? parseInt(status, 10) : undefined, raw);
        recordUsage(provider.name, model.id, 0, 0, true);
        noteLocalFailure(provider.name, model.id);
        // 402: the account needs payment — every model on it will say the same.
        if (isProviderFatal(raw) || status === '402') { noteKeyRejected(provider.name, raw); dead.add(provider.name); }
      }
    }
    return null;
  };

  // Hydracept answers in one piece (no token stream): commit, then send it
  // as a single delta.
  const paid = hydraceptPlan(need, opts.rawPrompt);
  const viaHydracept = async (why: string): Promise<MeshResult | null> => {
    if (!paid.cfg) return null;
    clearShown();
    const r = await tryHydracept(paid.cfg, { ...opts, errors, why });
    if (r) { onCommit(r.provider, r.model); onDelta(r.text); }
    return r;
  };
  // Known-slow routes announce themselves straight away.
  if (paid.leads || (wantsAgentic(need) && Date.now() >= agenticRestUntil) || need.complexity === 'deep') sayDeep();
  try {
  if (paid.leads) {
    const first = await viaHydracept(paid.why);
    if (first) return first;
  }

  // Recency questions get the self-searching model first.
  const agentic = await tryAgentic({
    systemInstruction: opts.systemInstruction,
    chatHistory: opts.chatHistory,
    userPrompt: opts.userPrompt,
    rawPrompt: opts.rawPrompt,
    need,
    errors,
    onDelta,
    onCommit,
  });
  if (agentic) return agentic;
  clearShown();   // the agentic model may have been cut part-way, too

  const { now: fastRoute, later: queueRoute } = splitQueueing(route);
  const geminiLeads = geminiFirst(need, opts.meshState, fastRoute);
  const first = geminiLeads ? await tryGemini() : await tryMesh(fastRoute);
  if (first) return first;
  const second = geminiLeads ? await tryMesh(fastRoute) : await tryGemini();
  if (second) return second;
  // Paying users skip the queue; everyone else reaches the paid model only
  // when every free one has failed.
  if (!paid.leads && need.priority) {
    const last = await viaHydracept('priority, before the queue');
    if (last) return last;
  }
  if (queueRoute.length) {
    const queued = await tryMesh(queueRoute);
    if (queued) return queued;
  }
  if (!paid.leads && !need.priority) {
    const last = await viaHydracept('every free model failed');
    if (last) return last;
  }

  const partial = bestPartial as MeshResult | null;
  if (partial) {
    console.warn(`[MESH-STREAM] every candidate failed; returning the longest cut answer (${partial.provider}/${partial.model})`);
    return { ...partial, text: `${partial.text.trimEnd()}

*This answer was cut off before the end — ask again for the rest.*` };
  }
  throw new Error(`MESH_EXHAUSTED:${errors.join(' | ')}`);
  } finally {
    clearTimeout(deepTimer);
  }
}

async function runNeuralMesh(opts: {
  systemInstruction: string;
  chatHistory: any[];
  userPrompt: string;
  attachments: any[];
  geminiAi: any;
  profile: QueryProfile;
  meshState: MeshStateT;
  /** Original question, before INTEL blocks were appended. */
  rawPrompt?: string;
}): Promise<MeshResult> {
  const errors: string[] = [];
  const need = {
    vision: opts.profile.hasVision,
    complexity: opts.profile.complexity,
    intent: opts.profile.intent,
    temporal: opts.profile.temporal,
    priority: opts.profile.priority,
  };

  // Live catalog supersedes the static OpenRouter ids, which rot within days.
  const catalog = await getDiscoveredModels(buildRegistry());
  const route = planRoute(need, opts.meshState, buildRegistry(), catalog.models);
  if (route.length > 0) {
    console.log(`[MESH] plan: ${route.slice(0, 4).map(r => `${r.provider.name}/${r.model.id}(${r.reason})`).join(' → ')}`);
  } else {
    console.warn('[MESH] plan is EMPTY — no configured provider can serve this request');
  }

  const paid = hydraceptPlan(need, opts.rawPrompt);
  if (paid.leads && paid.cfg) {
    const first = await tryHydracept(paid.cfg, { ...opts, errors, why: paid.why });
    if (first) return first;
  }

  const agenticResult = await tryAgentic({
    systemInstruction: opts.systemInstruction,
    chatHistory: opts.chatHistory,
    userPrompt: opts.userPrompt,
    rawPrompt: opts.rawPrompt,
    need,
    errors,
  });
  if (agenticResult) return agenticResult;

  const { now: fastRoute, later: queueRoute } = splitQueueing(route);
  const geminiLeads = geminiFirst(need, opts.meshState, fastRoute);

  if (geminiLeads) {
    const g = await runGeminiAttempt({ ...opts, hasVision: need.vision, errors, complexity: need.complexity });
    if (g) return g;
    const m = await runPlannedMesh({ route: fastRoute, ...opts, hasVision: need.vision, errors, complexity: need.complexity });
    if (m) return m;
  } else {
    const m = await runPlannedMesh({ route: fastRoute, ...opts, hasVision: need.vision, errors, complexity: need.complexity });
    if (m) return m;
    const g = await runGeminiAttempt({ ...opts, hasVision: need.vision, errors, complexity: need.complexity });
    if (g) return g;
  }

  if (paid.cfg && !paid.leads && need.priority) {
    const last = await tryHydracept(paid.cfg, { ...opts, errors, why: 'priority, before the queue' });
    if (last) return last;
  }
  if (queueRoute.length) {
    const q = await runPlannedMesh({ route: queueRoute, ...opts, hasVision: need.vision, errors, complexity: need.complexity });
    if (q) return q;
  }
  if (paid.cfg && !paid.leads && !need.priority) {
    const last = await tryHydracept(paid.cfg, { ...opts, errors, why: 'every free model failed' });
    if (last) return last;
  }

  console.error('[MESH] ALL PROVIDERS FAILED:', errors);
  throw new Error(`MESH_EXHAUSTED:${errors.join(' | ')}`);
}

// ═══════════════════════════════════════════════════════════════════════════
//  RESPONSE QUALITY GATE — repairs malformed AI output
// ═══════════════════════════════════════════════════════════════════════════

// Messages where canned follow-up chips are actively harmful. Stapling
// "[?] What's the most underrated feature?" onto someone describing burnout is
// the single most robotic thing this service can do, so when the model
// deliberately omitted chips on such a turn, we respect that instead of
// backfilling them.
const EMOTIONAL_RX = /\b(burn(ed|t)?\s*out|burnout|depress\w*|anxiet\w*|anxious|lonely|feel\w*\s+alone|grief|griev\w*|quit(ting)?\s+gaming|no\s+longer\s+enjoy|don'?t\s+enjoy|lost\s+interest|hardstuck|tilted|tilting|hopeless|worthless|addict\w*|ruining\s+my|hate\s+myself|kill\s+myself|end\s+it\s+all|end\s+my\s+life|self\s*harm|hurt(ing)?\s+myself|don'?t\s+(?:see|see\s+any)\s+(?:the\s+)?point|what'?s\s+the\s+point(?!\s+of\s+(?:the|a|an|this|that|these|those|his|her|their)\b)|no\s+point\s+(?:in|to)\s+(?:any|living|it)|nothing\s+matters|nothing\s+really\s+matters|give\s+up\s+on\s+everything|can'?t\s+go\s+on|don'?t\s+want\s+to\s+be\s+here|better\s+off\s+without\s+me|tired\s+of\s+living|feel(s|ing)?\s+(?:\w+\s+){0,2}(weird|empty|hollow|numb|awful|terrible|deflated|lost|down|worthless|like\s+shit))\b/i;

// Catches the model's own "I can't find this game" reply (the NEVER CLAIM A
// GAME DOESN'T EXIST template asks for phrasing like this). Suggesting
// "[?] beginner tips for <title>" right under a sentence saying the title
// came back empty is the same self-contradicting-chip problem the emotional
// case already had — found live in production asking about a fabricated
// title ("Chrono Aegis: Fractured Skies"), where the reply correctly declined
// to invent details but still appended two confident tip/feature chips for it.
const NOT_FOUND_RX = /\b(nothing'?s? coming back|couldn'?t find (?:any(?:thing)?|a game)|no (?:store page|wiki|coverage|results?)\s+(?:came up|found)|search came back empty|can'?t find (?:any(?:thing)?|a game) (?:called|named|on)|doesn'?t (?:seem to )?exist|isn'?t (?:a real|showing up)|no (?:info(?:rmation)?|data) on (?:a game|this) call(?:ed)?|don'?t have (?:any |reliable )?(?:data|info(?:rmation)?)\s+(?:on|for|about)|no live sources?\s+(?:are |is )?(?:pulling|coming|turning)|live sources? (?:came back|are) (?:thin|quiet|empty)|couldn'?t turn up|drew a blank|not matching anything|blanked on|never heard of|no sign of (?:it|that|a game))\b/i;

function shouldSkipAutoFollowUps(prompt: string, replyText: string, isCorrectionTurn: boolean): boolean {
  if (isCorrectionTurn) return true;
  if (EMOTIONAL_RX.test(prompt) || EMOTIONAL_RX.test(replyText)) return true;
  if (NOT_FOUND_RX.test(replyText)) return true;
  // Short conversational exchanges — chips are padding, not value.
  if (replyText.trim().length < 320) return true;
  return false;
}

/** "gta 6" → "Grand Theft Auto VI", "elden ring" → "Elden Ring". */
function displayTitle(game: string): string {
  const full = canonicalTitle(game);
  return full !== game ? full : titleCase(game);
}

function ensureFollowUps(text: string, profile: QueryProfile, skipAutoAppend = false, shielded = false): string {
  if (text.includes('[?]')) return text;
  if (skipAutoAppend) return text;
  // The stock lore chips include "What's the canonical ending of X?" — an
  // invitation to spoil the very game the shield is protecting.
  if (shielded) return text.trim() + '\n\n' + shieldChips(profile.game).join('\n');
  // `profile.game` is the lowercase lookup key ("gta 6"); a chip is read by a
  // person, so it gets the title as printed on the box.
  const title = profile.game ? displayTitle(profile.game) : null;
  return text.trim() + '\n\n' + fallbackChips(profile.intent, title, !!profile.temporal).join('\n');
}

// ═══════════════════════════════════════════════════════════════════════════
//  MAIN HANDLER
// ═══════════════════════════════════════════════════════════════════════════

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });

  // ── Health check route ─────────────────────────────────────────────────
  const url = new URL(req.url);
  if (req.method === 'GET' && url.pathname.endsWith('/health')) {
    const registry = buildRegistry();
    // webSearch.ts stays a dynamic import (it is only needed on scraped turns),
    // so reach for it the same way here rather than pulling it to module load.
    const [liveState, catalog, schemaReady, searchHealth] = await Promise.all([
      getMeshState(),
      getDiscoveredModels(registry),
      dbSchemaReady(),
      import('./webSearch.ts')
        .then(m => ({ backends: m.getSearchBackendHealth(), budget: m.getSearchBudget() }))
        .catch(() => ({ backends: {}, budget: null } as Record<string, unknown>)),
    ]);
    // Report what will ACTUALLY route, not the deploy-time list. Discovery
    // supersedes the static registry per provider, so showing `registry` here
    // made /health describe a mesh that no longer exists — the opposite of
    // what a diagnostic endpoint is for.
    const effective = catalog.models.length ? catalog.models : registry;
    const status = {
      cortex: 'v5-mesh-v3',
      // Three distinct states, because "configured" and "usable" are not the
      // same thing and conflating them hid a fully-missing schema in production.
      db: !dbConfigured
        ? 'NOT CONFIGURED (rate limiting degraded to in-memory)'
        : schemaReady
          ? 'connected'
          : 'SCHEMA MISSING — run supabase db push (rate limiting degraded to in-memory)',
      providers: Object.values(PROVIDERS).map(p => ({
        name: p.name,
        configured: !!Deno.env.get(p.keyEnv),
        models: effective.filter(m => m.provider === p.name).length,
        source: catalog.models.some(m => m.provider === p.name) ? catalog.source : 'static-fallback',
      })),
      // Web search is the only path to facts newer than the model weights, so
      // its state belongs on the health page. Every backend quiet here means
      // live answers silently degrade to training data, which is the failure
      // this endpoint exists to catch.
      //
      // `lastSeen` carries a CLASSIFICATION only — auth_failed, rate_limited,
      // upstream_error — never text from the vendor. This endpoint is reachable
      // with the anon key, which ships in the public bundle, so third-party
      // error bodies must not be relayed through it. The full reason is in the
      // server log, where only the operator can read it.
      search: {
        configured: {
          'google-cse': !!(Deno.env.get('GOOGLE_CSE_API_KEY') || Deno.env.get('GOOGLE_API_KEY')) && !!Deno.env.get('GOOGLE_CSE_ID'),
          serper: !!Deno.env.get('SERPER_API_KEY'),
          // The name the adapter actually reads (this said BRAVE_API_KEY, so
          // /health reported Brave as unconfigured with the key correctly set).
          brave: !!Deno.env.get('BRAVE_SEARCH_API_KEY'),
          searxng: true,   // public instances, no key needed
        },
        lastSeen: (searchHealth as any).backends ?? {},
        // Paid-search usage on THIS instance today, against the daily cap.
        budget: (searchHealth as any).budget ?? null,
      },
      // Which models are currently benched, and how much of today's free
      // allowance each one has already spent.
      mesh: effective.map(m => ({
        model: `${m.provider}/${m.id}`,
        vision: m.vision,
        tier: m.tier,
        usedToday: liveState.usage[`${m.provider}|${m.id}`] || 0,
        dailyCap: m.dailyCap,
        cooldownSec: liveState.cooldowns[`${m.provider}|${m.id}`] || 0,
      })),
      // Where the OpenRouter model list came from. "fallback" means discovery
      // failed and we are running on ids frozen at deploy time — which rot
      // within days, so it is worth noticing.
      catalog: {
        source: catalog.source,
        usableModels: catalog.models.length,
        withVision: catalog.visionCount,
        fetchedAt: catalog.fetchedAt ? new Date(catalog.fetchedAt).toISOString() : null,
        paidFallback: Deno.env.get('ENABLE_PAID_FALLBACK') === '1' ? 'enabled' : 'disabled',
      },
      // Configured or not, and how it's used. Never the key or project id.
      hydracept: (() => {
        const cfg = hydraceptConfig();
        return cfg
          ? { configured: true, capability: HYDRACEPT_CAPABILITY, role: 'last resort', missablesFirst: cfg.missablesFirst }
          : { configured: false };
      })(),
      agentic: {
        enabled: !!Deno.env.get('GROQ_API_KEY') && Deno.env.get('DISABLE_AGENTIC') !== '1',
        models: GROQ_AGENTIC,
        note: 'Self-searching models used for recency questions.',
      },
      gemini: !!Deno.env.get('GOOGLE_API_KEY'),
      // Per-model rotation state for the Gemini candidate pool — see
      // meshRouter.ts for why cycling across these ids multiplies the free
      // daily budget from ONE GOOGLE_API_KEY. "available" is what
      // planGeminiRoute() would actually offer for the next request right now.
      geminiRotation: !!Deno.env.get('GOOGLE_API_KEY') ? geminiCandidates().map(c => {
        const key = `Gemini|${c.id}`;
        return {
          model: c.id,
          usedToday: liveState.usage[key] || 0,
          dailyCap: c.dailyCap,
          cooldownSec: liveState.cooldowns[key] || 0,
        };
      }) : [],
      omniscience: {
        wikipedia: 'unauth (always on)',
        steamNews: 'unauth (always on)',
        gamingRSS: 'unauth (always on)',
        webSearch: 'multi-source (always on)',
        googleCSE: !!Deno.env.get('GOOGLE_CSE_ID') ? 'configured' : 'not configured (using free fallbacks)',
        serper: !!Deno.env.get('SERPER_API_KEY') ? 'configured' : 'not configured (using free fallbacks)',
        brave: !!Deno.env.get('BRAVE_SEARCH_API_KEY') ? 'configured' : 'not configured',
        supercellClashRoyale: !!Deno.env.get('CLASH_ROYALE_API_KEY'),
        supercellClashOfClans: !!Deno.env.get('CLASH_OF_CLANS_API_KEY'),
        supercellBrawlStars: !!Deno.env.get('BRAWL_STARS_API_KEY'),
      },
      cacheSize: responseCache.size,
      omniCacheSize: omniCache.size,
      steamGamesIndexed: Object.keys(STEAM_APPIDS).length,
      timestamp: new Date().toISOString(),
    };
    return new Response(JSON.stringify(status, null, 2), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }

  // ── Omniscience probe: GET /omni-test?game=<name> for diagnostics ─────
  //  Rate limited, because this route returns BEFORE runChatPipeline and so
  //  never reached the limiter that guards every other request. One call fans
  //  out to six live outbound fetches (Supercell, Wikipedia, Steam,
  //  RSS, web search) and burns ~7s of function time, and the anon key that
  //  reaches it ships inside the public frontend bundle. Verified pre-fix: six
  //  consecutive calls all returned 200 against a 5/min anon ceiling — a free
  //  traffic amplifier pointed at third parties, billed to this project.
  //  Charged to its own bucket so diagnostics cannot eat a real user's chat
  //  allowance, and vice versa.
  if (req.method === 'GET' && url.pathname.endsWith('/omni-test')) {
    const probeAuthed = await userIdFromAuthHeader(req);
    const probeBucket = probeAuthed
      ? `probe:u:${probeAuthed}`
      : `probe:${await anonBucket(req)}`;
    const probeRate = await checkRateLimit(probeBucket, 'chat', LIMITS_ANON);
    if (!probeRate.allowed) {
      return jsonResponse(
        { error: 'rate_limited', scope: probeRate.scope, retryAfter: probeRate.retryAfter },
        429,
        { 'Retry-After': String(probeRate.retryAfter || 60) },
      );
    }

    const game = url.searchParams.get('game') || 'clash royale';
    const blocks = await omniScrape(game, '', 5000);
    return new Response(JSON.stringify({
      game,
      blocksReturned: blocks.length,
      sources: blocks.map(b => ({ source: b.source, score: b.score, length: b.text.length, preview: b.text.slice(0, 200) })),
    }, null, 2), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
  }

  const startTime = Date.now();

  // The body is read once here because req.json() cannot be consumed twice,
  // and we need the `stream` flag before choosing the response shape.
  let rawBody: any;
  try {
    rawBody = await req.json();
  } catch {
    return jsonResponse(
      { text: '**Bad request:** the body must be valid JSON.', images: [], _meta: { error: true } },
      400,
    );
  }

  // ── Streaming path ──────────────────────────────────────────────────────
  // The Response is returned as soon as the stream is constructed so headers
  // flush immediately; the pipeline keeps running and writes into it. That is
  // what lets the client show retrieval progress instead of a blank spinner.
  if (rawBody?.stream === true) {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const sse = new SseWriter(controller);
        // Keeps the connection visibly alive while retrieval and a slow model
        // run, so the client's idle timeout only fires on a dead connection.
        const keepalive = setInterval(() => sse.ping(), SSE_KEEPALIVE_MS);
        let overrun: ReturnType<typeof setTimeout> | undefined;
        void (async () => {
          try {
            // Whole-turn ceiling. The platform kills the function at ~150 s
            // without closing the stream cleanly, and the player watched a
            // frozen chat for all of it. Answer with an error well before that.
            await Promise.race([
              runChatPipeline(req, rawBody, startTime, sse),
              new Promise((_, reject) => {
                overrun = setTimeout(() => reject(new Error(`TURN_TIMEOUT after ${TURN_BUDGET_MS}ms`)), TURN_BUDGET_MS);
              }),
            ]);
          } catch (error: any) {
            console.error('[FATAL-STREAM]', error);
            sse.send({ type: 'error', message: friendlyError(error) });
          } finally {
            clearInterval(keepalive);
            clearTimeout(overrun);
            sse.close();
          }
        })();
      },
    });
    return new Response(body, { headers: sseHeaders(corsHeaders) });
  }

  let overrun: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runChatPipeline(req, rawBody, startTime, null) as Promise<Response>,
      new Promise<Response>((_, reject) => {
        overrun = setTimeout(() => reject(new Error(`TURN_TIMEOUT after ${TURN_BUDGET_MS}ms`)), TURN_BUDGET_MS);
      }),
    ]);
  } catch (error: any) {
    console.error('[FATAL]', error);
    return jsonResponse({ text: `**That one didn't land.** ${friendlyError(error)}`, images: [], _meta: { error: true } });
  } finally {
    clearTimeout(overrun);
  }
});

// ── Turn budget ────────────────────────────────────────────────────────────
// The edge platform ends a request at ~150 s. Stop starting new models at
// MESH_DEADLINE_MS, and give up with a readable error at TURN_BUDGET_MS.
const MESH_DEADLINE_MS = 90_000;
const TURN_BUDGET_MS = 115_000;
const SSE_KEEPALIVE_MS = 10_000;

// Maps a thrown error onto something a player can act on.
function friendlyError(error: any): string {
  const raw = (error?.message || '').toLowerCase();
  if (raw.includes('turn_timeout')) return 'That one took too long on our side, so I stopped it. Send it again. If it had an image, a smaller screenshot helps.';
  if (raw.includes('mesh_exhausted')) return 'Everything is busy right now. Give it 30 seconds and send it again.';
  if (raw.includes('not found') || raw.includes('404') || raw.includes('not supported')) return 'The AI is unavailable for a moment. Try again shortly.';
  if (raw.includes('503') || raw.includes('demand') || raw.includes('unavailable')) return 'The AI is under heavy load right now — this is temporary, try again shortly.';
  if (raw.includes('429') || raw.includes('quota') || raw.includes('rate limit')) return 'Too many questions at once on our side. Wait 30 seconds and send it again.';
  if (raw.includes('400') || raw.includes('bad request')) return "That request couldn't be processed — possibly an unsupported attachment. Try text only.";
  if (raw.includes('api key') || raw.includes('authentication') || raw.includes('401')) return 'Something is misconfigured on our side. Please tell us through Feedback.';
  return 'Something broke on our side. Send it again.';
}

async function runChatPipeline(
  req: Request,
  body: any,
  startTime: number,
  sse: SseWriter | null,
): Promise<Response | void> {
  // Emits the terminal payload in whichever shape this request asked for.
  const finish = (payload: any, status = 200, extra: Record<string, string> = {}): Response | void => {
    if (sse) {
      sse.send({ type: 'final', text: payload?.text ?? '', meta: payload?._meta });
      return;
    }
    return jsonResponse(payload, status, extra);
  };
  const stage = (name: string, detail?: string) => sse?.send({ type: 'stage', stage: name, detail });
  // Something on the wire at once: the checks below take up to a second, and a
  // proxy that buffers until the first byte would hold everything back.
  stage('starting');

  try {
    const { prompt, chatHistory = [], redditContext = '', wikiContext = '', priceContext = '', attachments = [] } = body;

    // Stealth / incognito turn. Everything that would outlive the request is
    // suppressed: player-memory reads AND writes, request tracing, and shared
    // cache writes. Rate limiting still applies — that is abuse protection,
    // and it records a timestamp against a bucket, never any content.
    const ephemeral = body?.ephemeral === true;
    if (ephemeral) console.log('[STEALTH] ephemeral turn — no memory, no trace, no cache write');

    // Spoiler Shield context supplied by the client: the Discord bot's stored
    // progress + whether the reply lands in a shared server channel, or the web
    // client's local progress. Prompt context only — never security-bearing —
    // and every string in it is sanitized before it reaches a prompt.
    const clientSpoiler: ClientSpoilerContext | null =
      body?.spoiler && typeof body.spoiler === 'object'
        ? {
            mode: body.spoiler.mode === 'off' ? 'off' : 'shield',
            publicChannel: body.spoiler.publicChannel === true,
            progress: body.spoiler.progress && typeof body.spoiler.progress === 'object'
              ? Object.fromEntries(
                  Object.entries(body.spoiler.progress)
                    .filter(([k, v]) => typeof k === 'string' && typeof v === 'string' && k.trim().length >= 2)
                    .slice(0, 50)
                    // Bounded before it is hashed into the cache key and matched
                    // against game names; sanitizeProgress trims values again.
                    .map(([k, v]) => [k.slice(0, 120), (v as string).slice(0, 200)]),
                ) as Record<string, string>
              : {},
          }
        : null;

    // ── Payload sanity limits ───────────────────────────────────────────
    // Cheap structural rejects before anything expensive runs. A caller that
    // sends 2MB of "history" should not get to spend our scrape + LLM budget.
    if (typeof prompt !== 'string' || prompt.length > 8000) {
      return finish({
        text: '**Message too long.** Keep it under 8000 characters and try again.',
        images: [], _meta: { error: true, reason: 'prompt_too_long' },
      }, 200);
    }
    const boundedHistory = (Array.isArray(chatHistory) ? chatHistory : []).slice(-24);

    // Server-side attachment validation: reject malformed payloads, cap to 3,
    // restrict to common image MIME types. Downstream code uses cleanAttachments.
    // ~8MB of base64 per image is already generous for a screenshot.
    const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
    const cleanAttachments = (Array.isArray(attachments) ? attachments : [])
      .filter(a => a && typeof a.data === 'string'
        && a.data.length > 100 && a.data.length < 8_000_000
        && ALLOWED_MIME.has(a.mimeType))
      .slice(0, 3);

    // ── RATE LIMIT ──────────────────────────────────────────────────────
    // Signed-in users are bucketed by user id; everyone else by a salted hash
    // of their IP. Vision and image-gen cost far more than a text turn, so
    // they draw from the same allowance at a heavier weight.
    // Signature-verified; falls back to null (anonymous) if the token cannot
    // be validated, so a forged `sub` can never select another user's profile.
    const authedUserId = await userIdFromAuthHeader(req);

    // A verified bot caller buckets per Discord user. Without this the whole
    // Discord bot shares one IP bucket (40 turns/hour across every guild).
    // Note this yields a bucket only — `authedUserId` stays null, so the bot
    // path deliberately gets no player-profile access.
    const botCaller = authedUserId ? null : botCallerFromHeaders(req);

    const bucket = authedUserId
      ? `u:${authedUserId}`
      : botCaller
        ? `d:${botCaller.discordUserId}`
        : await anonBucket(req);
    // A bot caller has already been metered per tier by the bot itself, in
    // Postgres. Applying LIMITS_AUTHED here as well made the stricter of two
    // disagreeing limiters win, so a Pro user sold 20 turns/minute was cut off
    // at 12. LIMITS_BOT is the infrastructure ceiling that sits above every tier.
    const limits = botCaller ? LIMITS_BOT : (authedUserId ? LIMITS_AUTHED : LIMITS_ANON);
    const wantsImage = shouldGenerateImage(prompt);
    const kind: 'chat' | 'vision' | 'image_gen' =
      wantsImage ? 'image_gen' : (cleanAttachments.length > 0 ? 'vision' : 'chat');

    // Whole-bot breaker, checked first so a leaked token cannot mint fresh
    // snowflakes to escape the per-user ceiling. Counted in the same ledger, so
    // one extra RPC per bot request and none for anyone else.
    if (botCaller) {
      const botGlobal = await checkRateLimit('d:_global', kind, LIMITS_BOT_GLOBAL);
      if (!botGlobal.allowed) {
        console.warn(`[RATE-LIMIT] BOT GLOBAL breaker tripped on ${botGlobal.scope} (${botGlobal.day}/${botGlobal.dayLimit}d)`);
        return finish({
          text: `**Cooldown.** The bot is at capacity right now — give it a little while.`,
          images: [],
          _meta: { error: true, rateLimited: true, scope: botGlobal.scope, retryAfter: botGlobal.retryAfter },
        }, 429, { 'Retry-After': String(botGlobal.retryAfter) });
      }
    }

    // Needed by every turn that passes the limit below, and it degrades to an
    // empty state on failure, so it runs alongside instead of after.
    const meshStatePromise = getMeshState();
    // The model catalogue is asked for just before generation. On a cold
    // instance that was up to 4 s added after the search; started here, it is
    // done by then (the lookup is shared, so this never runs it twice).
    void getDiscoveredModels(buildRegistry()).catch(() => {});
    const rate = await checkRateLimit(bucket, kind, limits);
    if (!rate.allowed) {
      console.log(`[RATE-LIMIT] blocked ${bucket} on ${rate.scope} (${rate.minute}/${rate.minuteLimit}m ${rate.hour}/${rate.hourLimit}h ${rate.day}/${rate.dayLimit}d)`);
      const waitLabel = rate.scope === 'minute' ? 'a minute'
        : rate.scope === 'hour' ? 'a little while' : 'today';
      return finish({
        text: `**Cooldown.** You've hit the ${rate.scope} limit — give it ${waitLabel} and I'll be right here.\n\n${authedUserId ? '' : '**Tip:** signing in raises your limit considerably.'}`,
        images: [],
        _meta: {
          error: true, rateLimited: true, scope: rate.scope,
          retryAfter: rate.retryAfter, degraded: rate.degraded,
        },
      }, 429, { 'Retry-After': String(rate.retryAfter) });
    }

    pruneCache();

    const geminiKey = Deno.env.get('GOOGLE_API_KEY');
    const geminiAi = geminiKey ? lazyGemini(geminiKey) : null;

    // ── Image generation path (Gemini-only) ──
    if (wantsImage && geminiAi) {
      const imgRes = await generateImageWithRetry(geminiAi, prompt);
      if (imgRes) {
        return finish({
          ...imgRes,
          _meta: { provider: 'Gemini', model: 'image-gen', persona: 'Critic', intent: 'image', latencyMs: Date.now() - startTime },
        });
      }
    }

    // ── LAYER 1: QUERY CORTEX ──────────────────────────────────────────
    const profile = classifyQuery(prompt, cleanAttachments, boundedHistory);
    // Paid Discord tier. Trusted ONLY behind a verified bot token: anyone can
    // send the header, and it buys a paid model. 'free' is also what the bot
    // sends for a paying user past their daily fair-use point.
    profile.priority = !!botCaller && PAID_BOT_TIERS.has((req.headers.get('x-gg-bot-tier') || '').toLowerCase());
    const userIsCorrecting = isCorrection(prompt, boundedHistory);
    console.log(`[CORTEX] intent=${profile.intent} game=${profile.game || 'none'} complexity=${profile.complexity} persona=${profile.persona.name} correction=${userIsCorrecting}`);

    // Mesh state (today's spend + live cooldowns) and the player's profile are
    // independent lookups, so pay for them once, in parallel. Both degrade to
    // an empty value rather than failing the request.
    const [meshState, playerProfile] = await Promise.all([
      meshStatePromise,
      ephemeral ? Promise.resolve(null) : loadProfile(authedUserId),
    ]);

    // ── SPEED: cache check FIRST (saves 2.5s omni-scrape + LLM call on hit) ──
    // We hash on the inputs we already have: the user's prompt + any client-
    // provided contexts + last 2 messages of history + attachment fingerprints.
    // If hit, return immediately — skip omni-scrape AND the mesh.
    // Everything that makes this answer specific to this player — see cacheKey.
    const personalization = JSON.stringify({
      // The day is part of the answer: "is it out?" can flip at midnight, and
      // an answer cached on launch eve must not be served on launch day.
      day: new Date().toISOString().slice(0, 10),
      profile: playerProfile ?? null,
      spoiler: clientSpoiler,
      // The whole conversation, not a fingerprint of "progress-looking" turns:
      // the shield depends on which turn first named the game, so two chats
      // with the same last two turns could need opposite shields — and share
      // one cached answer. Hashed, so length is no concern.
      history: boundedHistory.map(m => [m?.sender ?? '', String(m?.text ?? '')]),
    });
    const earlyCacheKey = await cacheKey(prompt, boundedHistory, redditContext, wikiContext, priceContext, cleanAttachments, personalization);
    // "Try again" asks for a different answer, so it must not get the saved one.
    const fresh = body?.fresh === true;
    const earlyCached = fresh ? undefined : responseCache.get(earlyCacheKey);
    if (earlyCached && (Date.now() - earlyCached.ts) < CACHE_TTL_MS) {
      console.log(`[CACHE-EARLY] HIT ${earlyCacheKey} (${earlyCached.provider}/${earlyCached.model}) — skipping scrape + mesh`);
      return finish({
        text: earlyCached.text,
        images: [],
        _meta: {
          persona: earlyCached.persona,
          intent: profile.intent,
          game: profile.game,
          sources: earlyCached.sources || [],
          links: earlyCached.links || [],
          truncated: earlyCached.truncated || undefined,
          cached: true,
          latencyMs: Date.now() - startTime,
          cortex: 'v4.2-vision-refusal',
          ...(earlyCached.spoiler ? { spoiler: { ...earlyCached.spoiler, learned: earlyCached.spoiler.learned && !ephemeral } } : {}),
        },
      });
    }

    // ── STAGE 1: GAME RESOLVER ──────────────────────────────────────────
    // For vision queries with no text-identified game, run a fast Pass-1
    // call to identify the game from the image. This unlocks omni-scraping
    // for cases like "which card is this?" where the user provides no name.
    // The resolver and the OCR/crop pre-process (stage 1.4) are independent,
    // so they run side by side. Run one after the other they cost ~2.5-5 s of
    // the image turn before retrieval could even start.
    let resolvedGame: string | null = profile.game;
    const needsResolver = profile.hasVision && !resolvedGame;
    if (needsResolver) stage('identifying-game');
    const resolverPromise: Promise<string | null> = needsResolver
      ? resolveGameFromImage(geminiAi, cleanAttachments, meshState)
      : Promise.resolve(null);
    const enrichPromise: Promise<VisionEnrichment | null> = profile.hasVision && cleanAttachments?.length
      ? enrichVisionAttachments(cleanAttachments, geminiAi)
      : Promise.resolve(null);
    if (needsResolver) {
      resolvedGame = await resolverPromise;
      if (resolvedGame) {
        console.log(`[CORTEX] Game resolved from image: ${resolvedGame}`);
        // Update profile so downstream HUD knowledge picks the right game
        profile.game = resolvedGame;
      }
    }

    // ── STAGE 1.4: VISION PRE-PROCESS (OCR ground truth + HUD strip crop) ──
    // Two layers run in parallel for vision queries:
    //   • OCR pass — a dedicated Gemini-Flash call transcribes every visible
    //     text/digit/coordinate at full perception resolution. The transcript
    //     is injected as a HARD ground-truth block the analysis VLM cannot
    //     contradict. Kills "RTX 5060 Ti → RTX 3060"-style regularization.
    //   • HUD strip crop — bottom 22% of the image at native resolution is
    //     appended as a SECOND attachment. VLMs internally tile to ~768px,
    //     so a 4K screenshot's hotbar collapses to ~50px of perceived height.
    //     The crop restores those pixels for accurate slot/tool detection.
    // Started above, next to the game resolver. It is awaited only after live
    // retrieval below (which needs the game, not the OCR), so its few seconds
    // overlap the search instead of being added to it.
    let visionEnrichment: VisionEnrichment | null = null;
    let effectiveAttachments = cleanAttachments;
    if (profile.hasVision && cleanAttachments?.length) stage('reading-image');

    // ── STAGE 1.5: PROJECT PULSE (live web fusion on EVERY real query) ──
    // Fires on every non-chitchat prompt regardless of whether the user used
    // explicit temporal words ("latest", "new", "current"). The query formulation
    // adapts based on temporal signal but the search ALWAYS runs so the model
    // gets fresh facts to fuse with its training-side reasoning.
    const todayISO = new Date().toISOString().slice(0, 10);
    // "What can you do?", "hi", "thanks": nothing to look up. These used to
    // run a full web search ("what can you do 2026"), inherit the last game
    // from history, and wait several seconds for retrieval to answer a
    // question about ourselves.
    const smallTalk = !profile.hasVision && isSmallTalk(prompt);
    if (smallTalk) console.log('[CORTEX] small talk — skipping live retrieval');
    // A pronoun follow-up ("when is it coming out?") names no game, and the
    // omni-scraper below already inherits it from the conversation. PULSE ran
    // before that and searched the bare question ("when is it coming out?
    // 2026"), so the date the player asked for never reached the model. Give
    // it the same carried title.
    const pulseGame = resolvedGame
      || (!smallTalk && !detectGames(prompt, 1).length ? gamesFromHistory(boundedHistory, 1)[0] ?? null : null);
    if (!smallTalk) stage('searching', pulseGame || undefined);
    // PULSE and the omni-scraper used to run one after the other (~2.5 s, then
    // up to 8 s). They are independent, so they now run side by side, each
    // under a deadline: whatever has landed by then is used, the rest dropped.
    // The live feed: each source is announced the moment it lands. Titles stay
    // hidden until the Spoiler Shield has been resolved, and for good if it is
    // on (see toLink).
    let hideTitles = true;
    const announced = new Set<string>();
    const announce = (raw: SourceLink, subject?: string) => {
      const l = toLink(raw, hideTitles);
      if (!sse || !l) return;
      const key = `${l.source}|${l.host ?? ''}|${l.title}`;
      if (announced.has(key) || announced.size >= 8) return;
      announced.add(key);
      sse.send({ type: 'intel', source: l.source, title: l.title, host: l.host, date: l.date, subject });
    };
    const pulsePromise = smallTalk
      ? Promise.resolve({ fired: false, contextBlock: '', sourcesUsed: [], diagnostics: { reason: 'small-talk' } } as unknown as Awaited<ReturnType<typeof runPulse>>)
      : withDeadline(
      runPulse(prompt, pulseGame, todayISO, pulseGame ? canonicalTitle(pulseGame) : null)
        .then(p => {
          for (const b of p.topBlocks || []) announce({ source: b.source, title: b.title || '', url: b.url, date: b.publishedISO });
          return p;
        }),
      PULSE_BUDGET_MS,
      { fired: false, contextBlock: '', sourcesUsed: [], diagnostics: { reason: 'deadline' } } as unknown as Awaited<ReturnType<typeof runPulse>>,
    );

    // ── STAGE 2: OMNI-SCRAPER (server-side, parallel, 8s ceiling) ──────
    // A ceiling, not a delay: the fetches are raced against it and return the
    // moment they all settle, so a warm request still finishes in ~1-2s.
    // Measured on the deployed function, the old 4.5s/1.2s pair produced ONE
    // Wikipedia block where local runs produced five sources — the edge pays
    // DNS and TLS setup per host that a dev machine has already cached.
    // The comment here long claimed "1.6s" while the call passed 3000ms, and
    // web search ignored its timeout entirely and ran ~9s — so the budget
    // always expired and every block was thrown away. With web search now
    // actually bounded, the fast sources (wiki/steam/rss/invidious ~1.2s each,
    // concurrent) comfortably land inside 4.5s, which buys working live
    // retrieval for the cost of a couple of seconds on a scraped turn.
    // VISION queries ALWAYS get omni context — even "simple" classification —
    // so screenshots can be linked to live news/patches/Heroes-update content
    // (e.g. "this is the new Mini P.E.K.K.A Hero from the Oct 2024 update").
    // Text queries skip the scrape on simple chitchat for speed.
    // ALWAYS scrape when a game is detected — even for "simple" queries.
    // The user's screenshot comparison proves that simple questions like
    // "which is the newest hero" need live data. Complexity doesn't matter;
    // what matters is whether a game is involved.
    // Never gate live retrieval on successful game detection. A brand-new or
    // niche title is exactly the case where training data is worst AND where
    // detection is most likely to miss — gating here is how "007 First Light"
    // got answered from stale memory instead of the web. Scrape whenever the
    // prompt is a real question; runPulse already skips pure chitchat.
    const emotionalTurn = EMOTIONAL_RX.test(prompt);
    const shouldScrape = (!!resolvedGame || prompt.trim().length >= 12) && !emotionalTurn && !smallTalk;
    if (shouldScrape) stage('scanning-sources', resolvedGame || undefined);
    // Research EVERY title the prompt names, not just the first one matched.
    // The subjects are scraped concurrently under one shared budget, so two
    // games cost roughly the same wall time as one.
    const subjects = (() => {
      let found = detectGames(prompt, 3);
      // Pronoun follow-up: inherit whatever the conversation was about, so
      // "when were they released?" still researches both games.
      if (!found.length && !smallTalk) {
        found = gamesFromHistory(boundedHistory, 3);
        if (found.length) console.log(`[OMNI] carried from history: ${found.join(' | ')}`);
      }
      const primary = (resolvedGame ?? '').toLowerCase().trim();
      const merged = primary ? [primary, ...found.filter(g => g !== primary)] : found;
      return merged.slice(0, 3);
    })();
    if (subjects.length > 1) {
      console.log(`[OMNI] multi-subject scrape: ${subjects.join(' | ')}`);
    }
    // A pronoun follow-up detects no game of its own, which left the profile
    // blank and the follow-up chips reading "tips for this game". The
    // conversation plainly is about the carried title, so adopt it.
    if (!profile.game && subjects.length) profile.game = subjects[0];

    // ── SPOILER SHIELD ──────────────────────────────────────────────────
    // Resolved once the game is known (including a game carried over from
    // an earlier turn, so "who dies at the end?" after "I just beat Margit"
    // is still shielded). See spoilerShield.ts.
    const shield: ShieldState = resolveShield({
      prompt,
      history: boundedHistory,
      game: resolvedGame || subjects[0] || profile.game || null,
      intent: profile.intent,
      client: clientSpoiler,
      profileGames: Array.isArray(playerProfile?.games) ? playerProfile!.games as any[] : null,
    });
    if (shield.active) {
      console.log(`[SHIELD] ${shield.mode} game=${shield.game} progress=${shield.progress ?? '-'} source=${shield.source ?? '-'} public=${shield.publicChannel} risk=${shield.risk}`);
      // Holding back what the live INTEL says, while still answering, is a
      // harder instruction than most; prefer the flagship tier for it. Only
      // for story questions: once progress is known every question about the
      // game carries the directive, and "best settings for my 3060" should
      // not spend the scarcer flagship quota.
      if (shield.risk || shield.mode === 'unknown') profile.complexity = 'deep';
    }
    hideTitles = shield.active;
    // PULSE has read enough to answer from: stop holding the turn for whatever
    // else is still loading. Never resolves when PULSE came back thin.
    const enough = new Promise<void>(resolve => {
      pulsePromise.then(p => { if ((p.topBlocks?.length ?? 0) >= 3) resolve(); });
    });
    const onBlock = (b: ScrapeBlock) => {
      const [first] = b.links || [];
      announce(first ?? { source: b.source, title: '' }, b.subject);
    };
    // Deep turns may spend a little longer gathering; everything else answers
    // sooner from whatever the fast sources returned.
    const omniBudget = profile.complexity === 'deep' ? OMNI_BUDGET_DEEP_MS : OMNI_BUDGET_MS;
    const omniPromise: Promise<ScrapeBlock[]> = shouldScrape
      ? (subjects.length
          // PULSE already runs the web search for the lead title; a second one
          // here spent another paid search on near-identical results.
          ? Promise.all(subjects.map((s, i) => omniScrape(s, prompt, omniBudget, i === 0 && !!pulseGame, {
            // Only the lead game is covered by PULSE; the others need their own research.
            enough: i === 0 && pulseGame ? enough : undefined,
            onBlock,
          }))).then(r => r.flat())
          : omniScrape(null, prompt, omniBudget, false, { enough, onBlock }))
      : Promise.resolve([]);
    const [pulse, omniBlocks, enriched] = await Promise.all([pulsePromise, omniPromise, enrichPromise]);
    if (enriched) {
      visionEnrichment = enriched;
      effectiveAttachments = enriched.attachments;
      const d = enriched.diagnostics;
      console.log(
        `[VISION-PIPE] ocr=${d.ocrApplied ? d.ocrLines + ' lines · ' + d.ocrLatencyMs + 'ms' : 'skip'} `
        + `crop=${d.cropApplied ? d.cropWidth + 'x' + d.cropHeight : 'skip'} `
        + `cached=${!!d.cached}`,
      );
    }
    if (pulse.fired) {
      console.log(`[PULSE] fired (${pulse.diagnostics.mode}) — sources=${pulse.sourcesUsed.join(',')} blocks=${pulse.diagnostics.blocksUsed}/${pulse.diagnostics.blocksFound}`);
    }
    // Cap scales with how many games are in play so a second title cannot be
    // squeezed out of the context window by the first one's research. Kept
    // small on purpose: the whole request has to fit Groq's free-tier
    // tokens-per-minute ceiling, or every fast model rejects it (HTTP 413)
    // and the turn falls through to the slow tail of the mesh.
    const rankedOmni = rankAndCapContext(omniBlocks, subjects.length > 1 ? 6000 : OMNI_CONTEXT_CHARS);
    const omniContextStrings = omniBlocksToContextStrings(rankedOmni);

    // ── Build augmented prompt with all live context blocks + game card ──
    const contextBlocks: string[] = [];

    // Player memory goes FIRST: it shapes how everything after it should be
    // interpreted (their platform decides which fixes are even applicable).
    const profileBlock = buildProfileBlock(playerProfile, resolvedGame);
    if (profileBlock) {
      contextBlocks.push(profileBlock);
      console.log(`[MEMORY] profile injected (${profileBlock.length} chars)`);
    }

    // Learn from this turn. Fire-and-forget so the write never adds latency,
    // and skipped entirely when the regex extractor found nothing confident.
    if (authedUserId && !ephemeral) {
      const { patch, learned } = extractProfileFacts(prompt, resolvedGame);
      if (learned.length) {
        console.log(`[MEMORY] learned: ${learned.join(' ')}`);
        saveProfilePatch(authedUserId, patch);
      }
    }

    if (resolvedGame || subjects.length) {
      // Name EVERY game in play. This card used to announce a single "Detected
      // game", which in a two-game comparison told the model the other title
      // was not a game at all — it then declared a real, released title
      // nonexistent while holding that title's Wikipedia block.
      //
      // Crucially, only titles that ACTUALLY came back with research are
      // vouched for. Vouching for every requested subject would validate
      // invented games, which is the opposite failure and just as bad.
      const confirmed = [...new Set(
        rankedOmni.map(b => b.subject).filter((s): s is string => !!s),
      )];
      let gamesLine: string;
      if (confirmed.length > 1) {
        gamesLine =
          `Games researched below: ${confirmed.map(g => `**${g}**`).join(' and ')}\n`
          + `Each of these returned live sources, so each one is REAL — answer about all of them `
          + `and never tell the user one of these titles doesn't exist.\n`;
      } else if (confirmed.length === 1) {
        gamesLine = `Detected game: **${confirmed[0]}**\n`;
      } else {
        gamesLine = `Detected game: **${resolvedGame ?? subjects[0]}**\n`;
      }
      contextBlocks.push(
        `=== USER CONTEXT CARD ===\n${gamesLine}Detected intent: **${profile.intent}** (${profile.persona.emoji} ${profile.persona.name} mode)\nUse this to focus your answer specifically on this game and intent.\n=== END USER CONTEXT ===`
      );
    }
    // OMNI blocks first — they have highest authority (Official API > Wikipedia > Steam News > YouTube > RSS)
    contextBlocks.push(...omniContextStrings);

    if (wikiContext) {
      contextBlocks.push(
        `=== GAME WIKI INTEL (Fandom — depth lookup, treat as authoritative for lore/mechanics) ===\n${wikiContext}\n=== END GAME WIKI INTEL ===`
      );
    }
    if (redditContext) {
      contextBlocks.push(
        `=== REDDIT COMMUNITY INTEL (Live threads scraped right now — PRIORITISE for community sentiment, meta) ===\n${redditContext}\n=== END REDDIT COMMUNITY INTEL ===`
      );
    }
    if (priceContext) {
      contextBlocks.push(
        `=== LIVE PRICE INTEL (CheapShark — current prices, use for buy recommendations) ===\n${priceContext}\n=== END PRICE INTEL ===`
      );
    }

    // OCR ground-truth block — only present for vision queries where OCR
    // produced actual text. Goes LAST so it sits closest to the user prompt
    // when the model reads the context (highest recency / attention bias).
    if (visionEnrichment?.ocrBlock) {
      contextBlocks.push(visionEnrichment.ocrBlock);
    }

    // ── CORROBORATION: score how much the live sources actually agree ──────
    // Injected last so it is the final instruction the model reads before the
    // question. Turns silent wrongness into visible uncertainty: three
    // independent domains agreeing reads differently from one forum post.
    const corroborationInputs: CorroborationInput[] = [
      ...rankedOmni.map(b => ({
        source: b.source,
        text: b.text,
        url: (b as any).url,
        publishedISO: (b as any).publishedISO,
        authority: b.score ?? 5,
      })),
      ...(wikiContext ? [{ source: 'fandom-wiki', text: wikiContext, authority: 6 }] : []),
      ...(redditContext ? [{ source: 'reddit', text: redditContext, authority: 4 }] : []),
      // PULSE's results are in the same prompt; leaving them out reported
      // "SOURCE CONFIDENCE: NONE — answer from training data alone" over a
      // block that held the launch-day news.
      ...(pulse.topBlocks || []).map(b => ({
        source: b.source,
        text: b.text,
        url: b.url,
        publishedISO: b.publishedISO,
        authority: b.baseAuthority ?? 5,
      })),
    ];
    const corro = corroborate(corroborationInputs, pulse.diagnostics?.mode === 'temporal');

    // Zero usable sources means our retrieval layer failed, not that the
    // answer is unknowable. Make it loud (it is otherwise invisible) and hand
    // the question to a model that can search for itself.
    const retrievalStarved = corroborationInputs.length === 0 && !!resolvedGame;
    if (retrievalStarved) {
      console.warn(
        '[RETRIEVAL-STARVED] no live sources for "' + resolvedGame + '" — ' +
        'free search backends are likely rate-limited or serving captchas. ' +
        'Set SERPER_API_KEY or GOOGLE_CSE_ID for reliable search. ' +
        'Routing to a self-searching model as fallback.',
      );
      profile.temporal = true;   // routes through the agentic path below
    }
    console.log(`[CORROBORATION] ${corro.confidence} — ${corro.independentDomains} domains, ${corro.officialCount} official, ${corro.conflicts.length} conflicts`);
    if (!emotionalTurn && !smallTalk) {
      contextBlocks.push(corro.block);
    }

    // Spoiler Shield reminder goes LAST — after the INTEL, which is otherwise
    // the final thing the model reads and is full of late-game names.
    // Specific facts — names, numbers, locations, rewards, boss order — are
    // where a confident wrong answer does the most harm. One short rule, read
    // last, instead of the old ACCURACY LOCK (which was appended after the
    // prompt had already been built and so never reached any model).
    // Dates the sources still call "upcoming" that have already passed.
    // Launch coverage is written in advance, so on launch week nearly every
    // result says "set to launch November 19, 2026"; the models repeated that
    // tense even when told today's date. The arithmetic is done here, and the
    // model is handed the conclusion.
    if (!emotionalTurn && !smallTalk) {
      const elapsed = buildElapsedDatesBlock(
        [pulse.contextBlock || '', ...omniContextStrings, wikiContext || '', redditContext || ''].join('\n'),
        todayISO,
      );
      if (elapsed) {
        contextBlocks.push(elapsed);
        console.log('[FRESHNESS] past-dated "upcoming" claims flagged in sources');
      }
    }

    if (!emotionalTurn && !smallTalk) {
      contextBlocks.push(`=== ACCURACY ===
Answer from the INTEL above wherever it covers the question. For any specific name, number, location, reward or step that neither the INTEL nor well-established knowledge confirms, say you are not sure instead of guessing. Never invent one.
=== END ACCURACY ===`);
    }
    const shieldReminder = buildShieldReminder(shield, prompt);
    if (shieldReminder) contextBlocks.push(shieldReminder);

    // Small talk carries no INTEL, so the identity in BASE_SYSTEM is far from
    // the user turn, and a model would sometimes introduce itself under its
    // vendor name instead ("I'm Qwen, developed by Alibaba"). One line, read last.
    if (smallTalk) {
      contextBlocks.push(`=== ABOUT YOU ===
You are GameGuide-AI, a gaming assistant. Introduce yourself only as GameGuide-AI. Never name the model, company or lab behind you. Keep it short and friendly, list what you can do for a player (game help, builds, bosses, missables, lore without spoilers, tech fixes, screenshots, recommendations, prices), and invite them to ask about a game.
=== END ABOUT YOU ===`);
    }
    const augmentedPrompt = contextBlocks.length > 0
      ? `${prompt}\n\n${contextBlocks.join('\n\n')}`
      : prompt;

    // Build sources list for telemetry — combination of omni sources + client-provided contexts
    // Populated after the mesh runs: an agentic model does its own web search
    // and cites inline, so without this the answer looks ungrounded to
    // telemetry even though it is the best-sourced path we have.
    // Numbered to match the [1]…[4] the model sees on PULSE's blocks.
    const links = buildLinks([
      ...(pulse.topBlocks || []).map((b, i) => ({ n: i + 1, source: b.source, title: b.title || '', url: b.url, date: b.publishedISO })),
      ...rankedOmni.flatMap(b => b.links || []),
    ], shield.active);
    const sourcesList: string[] = [
      ...rankedOmni.map(b => b.source),
      ...(wikiContext ? ['fandom-wiki'] : []),
      ...(redditContext ? ['reddit'] : []),
      ...(priceContext ? ['cheapshark'] : []),
      ...(pulse.fired && pulse.sourcesUsed.some(s => s.startsWith('official:')) ? ['official-api'] : []),
      ...(pulse.fired && pulse.sourcesUsed.some(s => s.startsWith('web:')) ? ['web-search'] : []),
    ];

    // ── LAYER 5 (early): cache check ──
    const cKey = await cacheKey(prompt, boundedHistory, redditContext, wikiContext, priceContext, cleanAttachments, personalization);
    const cached = fresh ? undefined : responseCache.get(cKey);
    if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
      console.log(`[CACHE] HIT ${cKey} (${cached.provider}/${cached.model})`);
      // NOTE: provider/model deliberately excluded from public response — backend hidden.
      return finish({
        text: cached.text,
        images: [],
        _meta: {
          persona: cached.persona,
          intent: profile.intent,
          game: profile.game,
          sources: cached.sources || [],
          links: cached.links || [],
          truncated: cached.truncated || undefined,
          cached: true,
          latencyMs: Date.now() - startTime,
          ...(cached.spoiler ? { spoiler: { ...cached.spoiler, learned: cached.spoiler.learned && !ephemeral } } : {}),
        },
      });
    }

    // ── LAYER 2: PERSONA-AUGMENTED SYSTEM INSTRUCTION ──
    // GODMODE: when vision is active, prepend the strict observation protocol +
    // game-specific HUD knowledge BEFORE the persona overlay. This forces the
    // model to ground its analysis in pixel-level facts instead of guessing.
    const visionBlock = profile.hasVision ? '\n\n' + buildVisionPrompt(profile) : '';
    // Today's date goes into EVERY system prompt. It used to be added only
    // when PULSE fired or a game was detected, so a turn whose retrieval ran
    // out of time, or whose game wasn't recognised, reasoned from the model's
    // training-era "now": the day after GTA VI launched it still called it
    // "coming November 19, 2026". The full rule set rides along whenever
    // there is live data or a game to be current about; emotional turns get
    // only the date, never live-data disclaimers.
    const dateGroundingBlock = buildDateGrounding(todayISO, {
      full: !emotionalTurn && !smallTalk && (pulse.fired || !!resolvedGame || subjects.length > 0),
    });
    // Correction directive goes LAST so it sits closest to the user turn and
    // outranks the persona overlay + accuracy lock in the model's attention.
    const correctionBlock = userIsCorrecting
      ? '\n\n' + buildCorrectionDirective(prompt, resolvedGame)
      : '';
    // The shield sits just before the correction block: both need to be near
    // the user turn to outrank the persona overlay and the raw INTEL above.
    const shieldBlock = buildShieldDirective(shield) + buildSpoilItNote(shield);
    const personaOverlay = shieldPersonaOverlay(profile.persona.id, profile.persona.overlay || '', shield);
    // The render block sits after the persona (which sets voice) and before
    // the shield: what it governs is shape, and the persona must not override
    // it with a table on a client that cannot draw one.
    const renderBlock = buildRenderDirective(readRenderTarget(body));
    const systemInstruction = BASE_SYSTEM + dateGroundingBlock + visionBlock + pulse.contextBlock + personaOverlay + renderBlock + shieldBlock + correctionBlock;

    // ── LAYER 3 + 4: route + run mesh ──
    // effectiveAttachments = original images + HUD strip crop (when vision pipe ran).
    // The downstream VLM thus sees [full_frame, hud_zoom] and can cross-reference
    // the high-res HUD strip against the OCR ground-truth block in the prompt.
    stage('generating');
    // Links go out before the text, so [2] is clickable as it's written.
    // The game too: an answer stopped half-way should still know what it was about.
    sse?.send({ type: 'meta', meta: { links, game: profile.game } });
    const meshArgs = {
      systemInstruction,
      chatHistory: boundedHistory,
      userPrompt: augmentedPrompt,
      attachments: effectiveAttachments,
      geminiAi,
      profile,
      meshState,
      rawPrompt: prompt,
    };
    const result = sse
      ? await runNeuralMeshStreaming({
          ...meshArgs,
          onDelta: (t) => sse.send({ type: 'delta', text: t }),
          onReset: () => sse.send({ type: 'reset' }),
          onDeep: () => stage('deep'),
          deadlineAt: startTime + MESH_DEADLINE_MS,
          onCommit: (provider, model) => {
            // Tells the client generation actually started, so it can drop the
            // retrieval spinner and begin rendering.
            console.log(`[MESH-STREAM] ✓ committed to ${provider}/${model}`);
            sse.send({ type: 'stage', stage: 'streaming' });
          },
        })
      : await runNeuralMesh(meshArgs);

    // ── LAYER 4.5 (vision-only): SECOND-OPINION HOP ─────────────────────
    // If the first vision response expressed material uncertainty AND the
    // user's question is identification-critical, run a second vision
    // model and present the merged perspective. Cost: +1 call only when
    // the first one was uncertain (i.e. we're already paying with bad UX
    // if we don't).
    let finalText = result.truncated ? trimCutAnswer(result.text) : result.text;
    let secondOpinionUsed = false;
    if (profile.hasVision) {
      const isIdentificationQuery = /\b(what|which|who|name|identify) (is|game|card|character|class|item|hero|champion|operator|weapon|location|boss|mob)\b/i.test(prompt);
      const expressedUncertainty = /\b(unclear|cannot determine|not legible|appears to be|i'?m not sure|hard to tell)\b/i.test(result.text);
      // Streaming: the reader has already watched the first answer arrive, so
      // a blocking second call only adds 10-30 s before the turn closes, and
      // the merged text then replaces what they were reading. Non-streaming
      // callers (Discord) still get the cross-check, on a short leash.
      if (isIdentificationQuery && expressedUncertainty && !sse) {
        try {
          console.log('[VISION-2OP] First answer was uncertain on an ID query — fetching second opinion');
          const route = planRoute(
            { vision: true, complexity: profile.complexity, intent: profile.intent },
            meshState,
          );
          console.log('[VISION-2OP] route candidates:', route.map(r => r.model.id));
          // Any vision model other than the one that just answered.
          const second = route.find(r => r.model.id !== result.model && !keyRejected(r.provider.name));
          if (second && Deno.env.get(second.provider.keyEnv)) {
            const messages = buildOpenAIMessages(systemInstruction, boundedHistory, augmentedPrompt, effectiveAttachments, true);
            const altText = await callOpenAICompat({ ...second.provider, timeoutMs: SECOND_OPINION_TIMEOUT_MS }, second.model.id, messages, {
              maxTokens: VISION_MAX_TOKENS, temperature: 0.15,
            });
            // Merge — show original + second opinion as a labeled compare
            finalText = `${result.text}\n\n---\n\n## 🔁 Second Opinion (cross-check)\n\n${altText}\n\n*If the two answers agree on the key facts, treat them as confirmed. If they disagree, the disagreeing parts are uncertain — verify in-game.*`;
            secondOpinionUsed = true;
            console.log('[VISION-2OP] ✓ second opinion injected');
          }
        } catch (e: any) {
          console.warn('[VISION-2OP] failed (will not block response):', e.message);
        }
      }

      // Post-process: scrub the most common uncertainty-then-claim hallucination
      // pattern. e.g. "the hearts appear to be 5" → "(uncertain — verify in-game)"
      finalText = finalText.replace(
        /\b(appears? to (?:be|have)|hard to tell but|seems? like|might be|i think (?:there are|it'?s|it has))\s+(\d+|several|many|a few)\b/gi,
        '(uncertain — verify in-game)'
      );
    }

    // Agentic replies are web-grounded by construction — record it so
    // _meta.sources reflects reality rather than only OUR retrieval.
    if (result.model && result.model.includes('compound') && !sourcesList.includes('agentic-websearch')) {
      sourcesList.push('agentic-websearch');
    }

    // ── LAYER 5: quality gate ──
    finalText = liftTrailingQuestions(finalText);
    const skipFollowUps = shouldSkipAutoFollowUps(prompt, finalText, userIsCorrecting);

    // Suppressing the AUTO-append isn't enough: the model often writes its own
    // "[?]" chips despite the instruction not to. Observed on a message saying
    // "nothing matters" — it ended with "[?] What games are you usually
    // playing?", which lands as deflection. Strip them deterministically rather
    // than relying on prompt compliance for something this tone-sensitive.
    if (skipFollowUps) {
      finalText = finalText
        .split('\n')
        .filter(l => !/^\s*\[\?\]/.test(l))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    }

    // Spoiler Shield backstop: the model's instruction-following is the first
    // line, this is the second. It bars later echoes of names the reply itself
    // hid, and drops chips naming anything the reader can't already see —
    // "known" is what the player said, plus earlier replies minus their bars.
    if (shield.active) {
      finalText = guardShieldedReply(finalText, [
        prompt, shield.progress, shield.game,
        ...boundedHistory.slice(-8).map(m => {
          const t = String(m?.text ?? '');
          return m?.sender === 'user' ? t : t.replace(/\|\|[\s\S]*?\|\|/g, ' ');
        }),
      ]);
    }

    const polishedText = ensureFollowUps(
      finalText, profile, skipFollowUps,
      shield.active && (shield.mode === 'progress' || shield.mode === 'unknown'),
    );

    if (!ephemeral) responseCache.set(cKey, {
      text: polishedText,
      provider: result.provider,
      model: result.model,
      persona: profile.persona.name,
      ts: Date.now(),
      sources: sourcesList,
      links,
      truncated: result.truncated,
      spoiler: { mode: shield.mode, active: shield.active, game: shield.game, progress: shield.progress, learned: shield.learned },
    });

    // Durable trace so "why did it answer that?" stays answerable after the
    // fact — which sources were injected, which model actually replied.
    if (!ephemeral) recordTrace({
      bucket_key: bucket,
      prompt: prompt.slice(0, 2000),
      game: resolvedGame,
      intent: profile.intent,
      persona: profile.persona.name,
      provider: result.provider,
      model: result.model,
      sources: sourcesList,
      vision: profile.hasVision,
      corrected: userIsCorrecting,
      cached: false,
      latency_ms: Date.now() - startTime,
    });

    // NOTE: provider/model deliberately excluded from public response — backend hidden.
    // Server logs still record them via runNeuralMesh's [MESH] ✓ entries.
    return finish({
      text: polishedText,
      images: [],
      _meta: {
        persona: profile.persona.name,
        personaEmoji: profile.persona.emoji,
        intent: profile.intent,
        game: profile.game,
        complexity: profile.complexity,
        vision: profile.hasVision,
        visionMeta: profile.hasVision ? {
          attachmentCount: cleanAttachments.length,
          enrichedAttachmentCount: effectiveAttachments.length,
          ocrApplied: !!visionEnrichment?.diagnostics.ocrApplied,
          ocrLines: visionEnrichment?.diagnostics.ocrLines || 0,
          hudCropApplied: !!visionEnrichment?.diagnostics.cropApplied,
          provider: result.provider,
          model: result.model,
          secondOpinion: secondOpinionUsed,
          gameResolved: !!resolvedGame,
        } : undefined,
        secondOpinion: secondOpinionUsed,
        cached: false,
        latencyMs: Date.now() - startTime,
        cortex: 'v4.2-vision-refusal',
        sources: sourcesList,
        links,
        // The answer hit the length cap; clients can offer to carry on.
        truncated: result.truncated || undefined,
        // What the shield did, so clients can show it and persist `learned`
        // progress (the Discord bot to its table, the web to local storage).
        spoiler: {
          mode: shield.mode,
          active: shield.active,
          game: shield.game,
          progress: shield.progress,
          learned: shield.learned && !ephemeral,
        },
        gameResolved: resolvedGame !== profile.game ? false : !!resolvedGame,
        pulse: pulse.fired ? {
          sourcesUsed: pulse.sourcesUsed,
          blocksUsed: pulse.diagnostics.blocksUsed,
          query: pulse.diagnostics.query,
        } : undefined,
      },
    });

  } catch (error: any) {
    console.error('[FATAL]', error);

    return finish({
      text: `**That one didn't land.** ${friendlyError(error)}`,
      images: [],
      _meta: { error: true },
    });
  }
}
