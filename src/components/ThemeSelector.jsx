import React from 'react';
import { Moon, Sun } from 'lucide-react';

/** Day or night: one button that says what pressing it gives you. */
export default function ThemeSelector({ currentTheme, onThemeChange }) {
  const next = currentTheme === 'night' ? 'day' : 'night';
  const Icon = next === 'night' ? Moon : Sun;
  const label = `Switch to ${next}`;
  return (
    <button type="button" className="gg-round" onClick={() => onThemeChange(next)} aria-label={label} title={label}>
      <Icon size={19} aria-hidden="true" />
    </button>
  );
}
