import React, { memo } from 'react';
import { Shield } from 'lucide-react';

/**
 * What the chat is about, at a glance: the game, and what the Spoiler Shield
 * is holding back. Nothing is drawn before there is a game. (It used to carry
 * "Wiki" and "Web" lights too; they only knew about the browser's own lookups,
 * so they sat dark over answers read from six live pages. Each answer now
 * lists its own sources.)
 */
function ContextPill({ stealth, game, spoiler }) {
  const shield = spoiler?.active
    ? (spoiler.mode === 'progress' && spoiler.progress
        ? { label: 'Hidden past', value: spoiler.progress }
        : spoiler.mode === 'unknown' ? { label: 'Shield on', value: null } : null)
    : null;
  if (!stealth && !game) return <span />;

  return (
    <div className="cx-context" role="group" aria-label="Chat context">
      {stealth
        ? <span className="cx-context__game is-stealth"><span className="cx-context__eye" aria-hidden="true" />Stealth</span>
        : <span className="cx-context__game">{game}</span>}
      {shield && (
        <span className="cx-context__shield" title="Spoiler Shield: nothing past this point is shown unless you reveal it">
          <Shield size={14} aria-hidden="true" />
          <span className="cx-context__shield-label">{shield.label}</span>
          {shield.value && <strong>{shield.value}</strong>}
        </span>
      )}
    </div>
  );
}

export default memo(ContextPill);
