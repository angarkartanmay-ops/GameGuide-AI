import React from 'react';
import { Zap, ZapOff } from 'lucide-react';

/** The glow: one button that says what pressing it gives you. */
export default function ThemeSelector({ currentTheme, onThemeChange }) {
  const next = currentTheme === 'dim' ? 'neon' : 'dim';
  const Icon = next === 'dim' ? ZapOff : Zap;
  const label = next === 'dim' ? 'Turn the glow down' : 'Turn the glow up';
  return (
    <button type="button" className="gg-round" onClick={() => onThemeChange(next)} aria-label={label} title={label}>
      <Icon size={19} aria-hidden="true" />
    </button>
  );
}
