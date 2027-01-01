import React from 'react';
import { vivid } from '../utils/accent';
import '../styles/cartridge.css';

/**
 * A game as a cartridge, in plain HTML and CSS: the game's art on the label,
 * plastic in its accent. The chat uses it for the game in play and the shelf;
 * the landing uses it where the 3D one can't be drawn.
 */
export default function Cartridge({ art, accent, line, tall = false, cors = false, className = '', onArtError }) {
  return (
    <span className={`cart${tall ? ' cart--tall' : ''} ${className}`.trim()} style={accent ? { '--cart': vivid(accent) } : undefined}>
      <span className="cart__body">
        <span className="cart__grip" />
        <span className="cart__label">
          {art && <img src={art} alt="" decoding="async" crossOrigin={cors ? 'anonymous' : undefined} onError={onArtError || ((e) => { e.currentTarget.style.display = 'none'; })} />}
          {line && <span className="cart__line">{line}</span>}
        </span>
      </span>
    </span>
  );
}
