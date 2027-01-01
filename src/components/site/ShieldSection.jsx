import React, { useState } from 'react';
import { SHIELD_LINES, SHIELD_MILESTONES, isVisibleAt } from '../../site/showcase';

/**
 * Spoiler Shield to play with: move along the path, and the guide page opens
 * up to there. Starts at the beginning, so nothing is spoiled unless you move.
 * Hidden lines carry no text in the page until they are open.
 */
export default function ShieldSection() {
  const [at, setAt] = useState(0);
  const here = SHIELD_MILESTONES[at];
  const hidden = SHIELD_LINES.filter(l => !isVisibleAt(l, at)).length;
  return (
    <section id="shield" className="s-shield" aria-labelledby="shield-title">
      <div className="s-shield__say">
        <h2 id="shield-title">It won’t ruin the ending</h2>
        <p>Tell it how far you’ve played. Move along the path and watch the page open up behind you.</p>
        <fieldset className="s-path" style={{ '--at': at / (SHIELD_MILESTONES.length - 1) }}>
          <legend>Where are you in Elden Ring?</legend>
          <div className="s-path__stones">
            {SHIELD_MILESTONES.map((m, i) => (
              <label key={m.label} className={i <= at ? 'is-past' : undefined}>
                <input type="radio" name="milestone" checked={i === at} onChange={() => setAt(i)} />
                <i aria-hidden="true" />
                <span>{m.label}</span>
              </label>
            ))}
            <b className="s-path__gem" aria-hidden="true" />
          </div>
        </fieldset>
        <p className="s-shield__count" role="status">
          {hidden ? `${hidden} of ${SHIELD_LINES.length} lines covered. You ${here.progress}.` : 'Nothing left to cover. You finished it.'}
        </p>
      </div>
      <div className="s-guide" role="group" aria-label="Example guide page">
        {SHIELD_LINES.map((l, i) => {
          const open = isVisibleAt(l, at);
          return (
            <p key={l.text} className={`s-guide__leaf${open ? ' is-open' : ''}`} style={{ '--i': i }}>
              {open ? l.text : <span className="sr-only">Covered until {SHIELD_MILESTONES[l.stage].label}.</span>}
            </p>
          );
        })}
      </div>
    </section>
  );
}
