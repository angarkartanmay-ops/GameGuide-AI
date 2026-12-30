// Last touches on a finished answer. Pure, so Node can test it.

/** Does the text end the way a finished answer ends? */
const ENDS_CLEAN = /(?:[.!?…:)\]"'”’*_`|]|\p{Extended_Pictographic}\uFE0F?)\s*$/u;

/**
 * An answer that ran into the length cap stops mid-word ("Just let me know
 * and I'll break"). Cut back to the last thing that was finished: a whole
 * sentence, list item or table row. Returns the text unchanged when it
 * already ends cleanly, or when cutting would lose most of it.
 */
export function trimCutAnswer(text: string): string {
  let t = text.trimEnd();
  // An unclosed ||spoiler would show its words in plain text: drop it.
  if ((t.match(/\|\|/g) || []).length % 2 === 1) t = t.slice(0, t.lastIndexOf('||')).trimEnd();
  const fences = (t.match(/^```/gm) || []).length;
  if (fences % 2 === 1) return `${t}\n\`\`\``;

  const nl = t.lastIndexOf('\n');
  const lastLine = t.slice(nl + 1);
  const isRow = /^\s*\|/.test(lastLine);
  const isHeading = /^\s*#{1,6}\s/.test(lastLine);
  if (isRow ? /\|\s*$/.test(lastLine) : (!isHeading && ENDS_CLEAN.test(t))) return t;

  let cut = -1;
  if (!isRow && !isHeading) {
    const rx = /[.!?…](?:[)\]"'”’*_]*)(?=\s)/g;
    for (let m = rx.exec(lastLine); m; m = rx.exec(lastLine)) {
      // "1." and "- 2." open a list item, they don't end a sentence.
      if (/^\s*(?:[-*]\s*)?\d+\.$/.test(lastLine.slice(0, m.index + 1))) continue;
      cut = nl + 1 + m.index + m[0].length;
    }
  }
  if (cut === -1) cut = Math.max(0, nl);
  const kept = t.slice(0, cut).trimEnd().replace(/\n\s*#{1,6}\s[^\n]*$/, '').trimEnd();
  return kept.length >= t.length * 0.5 ? kept : t;
}

/**
 * Some models write their follow-up questions as an ordinary bullet list at
 * the end instead of as [?] lines, so the reader gets a dead list and then
 * generic chips below it. Turn that list into the chips it was meant to be.
 */
export function liftTrailingQuestions(text: string): string {
  if (text.includes('[?]')) return text;
  const lines = text.trimEnd().split('\n');
  const questions: string[] = [];
  let i = lines.length - 1;
  for (; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = /^(?:[-*•]|\d+[.)])\s+(.{8,160}\?)["*_”]*$/.exec(line);
    if (!m) break;
    questions.unshift(m[1].replace(/[*_"“”]/g, '').trim());
  }
  if (questions.length < 2) return text;
  // The line introducing the list goes too ("Want to know more?", "**Next:**").
  if (i >= 0 && lines[i].trim().length <= 90 && /(?::|\?|:\*\*|\*\*)\s*$/.test(lines[i].trim())) i--;
  const body = lines.slice(0, i + 1).join('\n').trimEnd();
  if (body.length < 40) return text;
  return `${body}\n\n${questions.slice(0, 4).map(q => `[?] ${q}`).join('\n')}`;
}

type ChipIntent = 'lore' | 'build' | 'troubleshoot' | 'speedrun' | 'meta' | 'review' | 'comparison' | 'general';

const CHIPS: Record<ChipIntent, (g: string) => string[]> = {
  troubleshoot: g => [`Which ${g} settings matter most for FPS?`, `Does ${g} have any known crashes right now?`],
  build: g => [`What should I farm first for this build in ${g}?`, 'What do I swap in once I hit late game?'],
  lore: g => [`What lore in ${g} do most players walk past?`, `Which ${g} fan theories actually hold up?`],
  speedrun: g => [`What's the first skip worth learning in ${g}?`, `Which ${g} category should a beginner run?`],
  meta: g => [`What's the strongest off-meta pick in ${g}?`, `What did the last ${g} patch change?`],
  review: g => [`What should I play if I loved ${g}?`, `Is ${g} worth it at full price?`],
  comparison: () => ['Which one is better with friends?', 'Which one would you start with, and why?'],
  general: g => [`What do most players miss in ${g}?`, `What should I do first in ${g}?`],
};

/** Stand-in chips for when the model wrote none. `title` as it should be shown. */
export function fallbackChips(intent: string, title: string | null, temporal = false): string[] {
  const g = title || 'this game';
  if (temporal && title && intent === 'general') {
    return [`What changed in the last ${g} update?`, `Is ${g} worth playing right now?`].map(q => `[?] ${q}`);
  }
  return (CHIPS[intent as ChipIntent] || CHIPS.general)(g).map(q => `[?] ${q}`);
}
