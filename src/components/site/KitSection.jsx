import React from 'react';
import { CAPABILITIES } from '../../site/capabilities';

// In the order the controller lights up for them (STOPS in site/scene/gamepad.js).
const KIT = ['missables', 'vision', 'price', 'share', 'stealth', 'discover'].map(id => CAPABILITIES.find(c => c.id === id));

/**
 * The rest of what it does. With 3D, a controller beside the list comes apart
 * and lights the part that goes with what you are reading (useStage); without
 * it, this is a plain two-column list.
 */
export default function KitSection({ onAsk }) {
  return (
    <section id="kit" className="s-kit" aria-labelledby="kit-title">
      <h2 id="kit-title">Also in your bag</h2>
      <div className="s-kit__pad" aria-hidden="true" />
      <ol className="s-kit__list">
        {KIT.map((c) => (
          <li key={c.id}>
            <div>
              <h3>{c.label}</h3>
              <p>{c.body}</p>
              {c.tries[0].startsWith('/')
                ? <button type="button" className="s-try" onClick={() => onAsk(c.tries[0], { draft: true })}>Try <code>{c.tries[0]}</code></button>
                : <p className="s-kit__try">{c.tries[0]}</p>}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}
