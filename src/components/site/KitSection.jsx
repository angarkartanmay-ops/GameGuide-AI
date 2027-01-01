import React from 'react';
import { CAPABILITIES } from '../../site/capabilities';

const KIT = ['missables', 'vision', 'price', 'share', 'stealth', 'discover'].map(id => CAPABILITIES.find(c => c.id === id));

/** The rest of what it does, one line each, opening to how. */
export default function KitSection({ onAsk }) {
  return (
    <section id="kit" className="s-kit" aria-labelledby="kit-title">
      <h2 id="kit-title">Also in your bag</h2>
      <div>
        {KIT.map((c, i) => (
          <details key={c.id} name="kit" open={i === 0}>
            <summary>{c.label}<span>{c.hint.startsWith('/') ? '' : c.hint}</span></summary>
            <p>{c.body}</p>
            {c.tries[0].startsWith('/')
              ? <button type="button" className="s-try" onClick={() => onAsk(c.tries[0], { draft: true })}>Try <code>{c.tries[0]}</code></button>
              : <p className="s-kit__try">{c.tries[0]}</p>}
          </details>
        ))}
      </div>
    </section>
  );
}
