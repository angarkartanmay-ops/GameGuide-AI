import React, { memo, useRef } from 'react';
import { Compass, MapPin, Newspaper, Shield, Tag } from 'lucide-react';
import Cartridge from '../Cartridge';

/**
 * Beside the chat on a wide screen: the game being talked about as the
 * cartridge that is in the slot, where the player is in it (what the Spoiler
 * Shield works from), and the things they are most likely to want for it. On
 * anything narrower the same things are in the top bar and the composer.
 */
function GamePanel({ game, cover, accent, spoiler, onAsk, onDraft, disabled }) {
  const at = spoiler?.active && spoiler.mode === 'progress' ? spoiler.progress : null;
  const slot = useRef(null);
  // The cartridge turns to face the mouse. Written to the element, not state.
  const turn = (e) => {
    if (e.pointerType !== 'mouse') return;
    const r = e.currentTarget.getBoundingClientRect();
    slot.current?.style.setProperty('--tx', `${((e.clientX - r.left) / r.width - 0.5) * 34}deg`);
    slot.current?.style.setProperty('--ty', `${(0.5 - (e.clientY - r.top) / r.height) * 22}deg`);
  };
  const rest = () => { slot.current?.style.removeProperty('--tx'); slot.current?.style.removeProperty('--ty'); };

  return (
    <aside className="cx-panel" aria-label={`${game} tools`}>
      <div className="cx-slot" ref={slot} onPointerMove={turn} onPointerLeave={rest}>
        {/* Keyed by the game: a new one is swapped in. */}
        <span className="cx-slot__in" key={game}>
          <Cartridge tall art={cover} accent={accent} line={cover ? null : game} />
        </span>
      </div>
      <h2 className="cx-panel__name">{game}</h2>
      <button type="button" className="cx-panel__progress" onClick={() => onDraft(`/progress ${game} : `)}>
        <Shield size={18} aria-hidden="true" />
        <span>
          {at ? <>You&apos;re at <strong>{at}</strong>. Anything later stays hidden.</> : <>Set where you are, and nothing past it gets spoiled.</>}
        </span>
      </button>
      <ul className="cx-panel__cmds">
        <li><button type="button" onClick={() => onAsk(`/missables ${game}`)} disabled={disabled}><Compass size={18} aria-hidden="true" />What can I still miss?</button></li>
        <li><button type="button" onClick={() => onAsk(`What changed in the latest ${game} update?`)} disabled={disabled}><Newspaper size={18} aria-hidden="true" />Latest update</button></li>
        <li><button type="button" onClick={() => onAsk(`/price ${game}`)} disabled={disabled}><Tag size={18} aria-hidden="true" />Best price now</button></li>
        <li><button type="button" onClick={() => onDraft(`/progress ${game} : `)}><MapPin size={18} aria-hidden="true" />{at ? 'Update my progress' : 'Set my progress'}</button></li>
      </ul>
    </aside>
  );
}

export default memo(GamePanel);
