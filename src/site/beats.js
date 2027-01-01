// The captions of the landing's walk, and where in the scroll each one shows
// (0 to 1). Kept apart from the 3D code so the page can show them without it.
// scene/world.js poses the level for the same ranges.

import { HOW_DEMO } from './showcase.js';

export const BEAT_RANGES = [
  [0.12, 0.225], [0.25, 0.365], [0.39, 0.505], [0.535, 0.65], [0.71, 0.84], [0.925, 2],
];

export const BEATS = [
  { title: 'Ask like you’d ask a friend', text: 'A boss, a build, a quest, a screenshot of the menu you’re lost in. Plain words are fine.' },
  { title: 'It reads before it answers', text: 'Wikis, patch notes and the web, looked up when you ask and listed with the answer.' },
  { title: 'Plant a flag where you are', text: 'Once per game, and it remembers.', code: HOW_DEMO.command },
  { title: 'Everything past it stays covered', text: 'Spoilers wait under a bar until you choose to look. Move your flag and the next stretch opens up.' },
  { title: 'Nothing good left behind', text: 'Ask what you can still miss for good: items, quests, trophies, one-time choices.', code: '/missables Elden Ring' },
  { title: 'You always know where to go next', text: 'Free on the web, no account needed to ask.' },
];
