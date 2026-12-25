import React, { useEffect, useState } from 'react';
import { fetchDaily, heroStat, parseDaily, readStored, writeStored } from '../../site/daily';

const store = () => { try { return window.localStorage; } catch { return null; } };

/**
 * What everyone is playing on Steam today, from the same daily list the
 * landing page uses. Real chart positions or nothing: if the list can't be
 * fetched the block isn't drawn, rather than showing stand-ins as live.
 */
export default function TrendingFeed({ onAsk }) {
  const [games, setGames] = useState(() => readStored(store())?.daily.hero || null);

  useEffect(() => {
    if (games) return undefined;
    let cancelled = false;
    fetchDaily({ timeoutMs: 5000 }).then((body) => {
      if (cancelled || !body) return;
      writeStored(store(), body, {});
      setGames(parseDaily(body).hero);
    });
    return () => { cancelled = true; };
  }, [games]);

  const rows = (games || []).map((g) => ({ ...g, stat: heroStat(g) })).filter((g) => g.stat)
    .sort((a, b) => a.stat.rank - b.stat.rank);
  if (!rows.length) return null;

  return (
    <section className="cx-trend" aria-labelledby="cx-trend-title">
      <h3 id="cx-trend-title" className="cx-sub">Hot on Steam today</h3>
      <ol className="cx-trend__list">
        {rows.map((g) => (
          <li key={g.appid}>
            <button type="button" className="cx-trend__row" onClick={() => onAsk(`What's happening in ${g.name} right now, and is it worth jumping in?`)}>
              <span className="cx-trend__rank" aria-label={`Number ${g.stat.rank}`}>{g.stat.rank}</span>
              <img src={g.header || g.cover} alt="" loading="lazy" onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />
              <span className="cx-trend__name">{g.name}</span>
              <span className="cx-trend__stat">
                {g.stat.move && (
                  <span className="cx-trend__move">{g.stat.move.kind === 'up' ? `Up ${g.stat.move.by}` : 'New'}</span>
                )}
                {g.stat.peak && <span>{g.stat.peak} playing</span>}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
