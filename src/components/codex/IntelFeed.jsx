import React, { memo } from 'react';
import { BookOpen, Database, Globe, MessagesSquare, Newspaper, Tag } from 'lucide-react';
import { sourceLabel } from '../../utils/sources';

const ICONS = {
  wikipedia: BookOpen, 'fandom-wiki': BookOpen,
  'steam-news': Newspaper, rss: Newspaper, 'official-news': Newspaper,
  reddit: MessagesSquare, cheapshark: Tag,
  'supercell-api': Database, 'official-api': Database,
};

/**
 * The live feed: each source drops in as it comes back, newest at the bottom,
 * the way a kill feed fills during a match. It shows what was actually read
 * for this question, not a progress animation.
 */
function IntelFeed({ rows }) {
  return (
    <ul className="cx-feed" aria-label="Sources found so far">
      {rows.map((r) => {
        const Icon = ICONS[r.source] || Globe;
        return (
          <li key={r.key} className="cx-feed__row">
            <Icon size={15} aria-hidden="true" />
            <span className="cx-feed__title">{r.title || sourceLabel(r.source)}</span>
            {(r.host || r.title) && <span className="cx-feed__host">{r.host || sourceLabel(r.source)}</span>}
          </li>
        );
      })}
    </ul>
  );
}

export default memo(IntelFeed);
