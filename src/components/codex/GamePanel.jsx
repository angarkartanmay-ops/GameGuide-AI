import React, { memo } from 'react';
import { Compass, MapPin, Newspaper, Shield, Tag } from 'lucide-react';

/**
 * Beside the chat on a wide screen: the game being talked about, where the
 * player is in it (what the Spoiler Shield works from), and the things they
 * are most likely to want for it. On anything narrower the same things are in
 * the top bar and the composer.
 */
function GamePanel({ game, cover, spoiler, onAsk, onDraft, disabled }) {
  const at = spoiler?.active && spoiler.mode === 'progress' ? spoiler.progress : null;
  return (
    <aside className="cx-panel" aria-label={`${game} tools`}>
      <div className="cx-panel__card">
        {cover && <img className="cx-panel__cover" src={cover} alt="" onError={(e) => { e.currentTarget.style.display = 'none'; }} />}
        <div className="cx-panel__body">
          <h2 className="cx-panel__name">{game}</h2>
          <button type="button" className="cx-panel__progress" onClick={() => onDraft(`/progress ${game} : `)}>
            <Shield size={16} aria-hidden="true" />
            <span>
              {at ? <>You&apos;re at <strong>{at}</strong>. Anything later stays hidden.</> : <>Set where you are, and nothing past it gets spoiled.</>}
            </span>
          </button>
          <ul className="cx-panel__cmds">
            <li><button type="button" onClick={() => onAsk(`/missables ${game}`)} disabled={disabled}><Compass size={16} aria-hidden="true" />What can I still miss?</button></li>
            <li><button type="button" onClick={() => onAsk(`What changed in the latest ${game} update?`)} disabled={disabled}><Newspaper size={16} aria-hidden="true" />Latest update</button></li>
            <li><button type="button" onClick={() => onAsk(`/price ${game}`)} disabled={disabled}><Tag size={16} aria-hidden="true" />Best price now</button></li>
            <li><button type="button" onClick={() => onDraft(`/progress ${game} : `)}><MapPin size={16} aria-hidden="true" />{at ? 'Update my progress' : 'Set my progress'}</button></li>
          </ul>
        </div>
      </div>
    </aside>
  );
}

export default memo(GamePanel);
