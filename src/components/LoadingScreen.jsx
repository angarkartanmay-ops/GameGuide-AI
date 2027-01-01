import React from 'react';
import BrandMark from './BrandMark';

/** The moment before the chat: the mark in the dark, its diamond dropping in. */
export default function LoadingScreen({ isExiting }) {
  return (
    <div className={`cx-splash${isExiting ? ' is-out' : ''}`} role="status">
      <BrandMark size={84} />
      <span className="sr-only">Opening GameGuide</span>
    </div>
  );
}
