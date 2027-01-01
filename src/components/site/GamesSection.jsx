import React, { useState } from 'react';
import { heroStat } from '../../site/daily';
import Cartridge from '../Cartridge';

const asks = (name) => [
  `What should I know before starting ${name}?`,
  `What changed in the latest ${name} update?`,
  `What can I permanently miss in ${name}?`,
];

function stat(g) {
  const s = heroStat(g);
  if (!s) return 'Any game works, old or new.';
  const bits = [`Number ${s.rank} on Steam today`];
  if (s.peak) bits.push(`${s.peak} playing at its peak`);
  return `${bits.join(', ')}.`;
}

/** Today's games in type as tall as a person, sliding past as you scroll. Press one to ask about it. */
export default function GamesSection({ games, today, onAsk }) {
  const [at, setAt] = useState(1);
  const game = games[at] || games[0];
  const half = Math.ceil(games.length / 2);
  const word = (g, i) => (
    <button key={g.appid} type="button" className="s-word" aria-pressed={i === at} onClick={() => setAt(i)}>{g.name}</button>
  );
  return (
    <section id="games" className="s-games" aria-labelledby="games-title">
      <h2 id="games-title">{today ? 'What people are playing today' : 'Pick a game, any game'}</h2>
      <div className="s-words">
        <div className="s-run s-run--a">{games.slice(0, half).map(word)}</div>
        <div className="s-run s-run--b">{games.slice(half).map((g, i) => word(g, i + half))}</div>
      </div>
      <div className="s-peek" aria-live="polite">
        <div className="s-peek__cart" key={game.appid}><Cartridge art={game.cover} accent={game.accent} tall /></div>
        <div>
          <h3>{game.name}</h3>
          <p>{stat(game)}</p>
        </div>
        <ul>
          {asks(game.name).map((q) => <li key={q}><button type="button" onClick={() => onAsk(q)}>{q}</button></li>)}
        </ul>
      </div>
    </section>
  );
}
