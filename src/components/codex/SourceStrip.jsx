import React, { useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { sourceLabel, sourceSummary } from '../../utils/sources';

const day = (iso) => new Date(`${iso}T00:00:00Z`)
  .toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

/**
 * What an answer was read from, in one line under its byline: "Read ign.com,
 * wikipedia.org and 2 more". Opens to the pages themselves, numbered the way
 * the text cites them. It sits above the answer from the first word on, so
 * nothing jumps when the answer finishes.
 */
export default function SourceStrip({ links, others, hiddenTitles }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const items = [...links, ...others];
  if (!items.length) return null;
  const text = `Read ${sourceSummary(items)}`;
  if (!links.length) return <p className="cx-read">{text}</p>;

  return (
    <div className="cx-read">
      <button type="button" className="cx-read__toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen((o) => !o)}>
        <span>{text}</span>
        <ChevronDown size={14} aria-hidden="true" className={open ? 'is-flipped' : undefined} />
      </button>
      {open && (
        <div id={id}>
          <ol className="cx-links" aria-label="Pages read for this answer">
            {links.map((l) => (
              <li key={`${l.n}-${l.url}`}>
                <span className="cx-links__n" aria-hidden="true">{l.n || ''}</span>
                <a href={l.url} target="_blank" rel="noopener noreferrer nofollow ugc">
                  <span className="cx-links__title">{l.title || sourceLabel(l.source)}</span>
                  <span className="cx-links__host">{l.date ? `${l.host}, ${day(l.date)}` : l.host}</span>
                </a>
              </li>
            ))}
          </ol>
          {hiddenTitles && <p className="cx-links__note">Spoiler Shield is on, so page titles are left out. The pages themselves can spoil.</p>}
        </div>
      )}
    </div>
  );
}
