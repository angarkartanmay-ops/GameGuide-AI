import React, { useRef } from 'react';
import Cartridge from '../Cartridge';

const TAP_PX = 8;

/**
 * Where the cartridge sits. The 3D one is drawn over this box; without it the
 * CSS one shows. Drag to turn it, press it for the next game.
 */
export default function Hang({ game, line, sceneRef, onNext }) {
  const from = useRef(null);
  const moved = useRef(false);
  const end = () => { from.current = null; sceneRef.current?.hold(null); };
  return (
    <button
      type="button"
      className="s-hang"
      aria-label={`${game.name} cartridge. Press for the next game.`}
      onPointerDown={(e) => {
        from.current = [e.clientX, e.clientY];
        moved.current = false;
        e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        if (!from.current) return;
        const x = e.clientX - from.current[0];
        const y = e.clientY - from.current[1];
        if (Math.hypot(x, y) > TAP_PX) moved.current = true;
        if (moved.current) sceneRef.current?.hold({ x, y });
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onClick={() => { if (!moved.current) onNext(); moved.current = false; }}
    >
      <Cartridge art={game.header || game.cover} accent={game.accent} line={line} cors />
    </button>
  );
}
