import React, { useCallback, useEffect, useRef, useState } from 'react';
import useDailyGames from '../site/useDailyGames';
import usePageMeta from '../site/usePageMeta';
import { pathForView } from '../site/route';
import { scrollToId, useCalm } from '../site/motion';
import SiteNav from './site/SiteNav';
import SiteFooter from './site/SiteFooter';
import Hero from './site/Hero';
import GamesSection from './site/GamesSection';
import ShieldSection from './site/ShieldSection';
import DiscordSection from './site/DiscordSection';
import KitSection from './site/KitSection';
import Closing from './site/Closing';
import useStage from './site/useStage';
import ErrorBoundary from './ErrorBoundary';
import { track } from '../utils/analytics';
import '../styles/site.css';

const EXIT_MS = 420;
const WARM_DELAY_MS = 2500;
const GAME_KEY = 'gg.site.game.v2';
const DEFAULT_LINE = 'Stuck? Ask me.';

/** One section failing must not blank the page: it is left out and the rest still works. */
function Safe({ name, children }) {
  return <ErrorBoundary scope={`landing:${name}`} fallback={null}>{children}</ErrorBoundary>;
}

/**
 * The landing page. A cartridge over a data grid at night; scroll and it plugs
 * in, a level rises and you follow the diamond through what GameGuide does,
 * until the level turns out to be the logo. Below it, things to press and a
 * controller that comes apart. The 3D layer is an extra (useStage): the page
 * is whole without it. Two 3D parts always have a full opaque screen between
 * them, because they share one canvas.
 */
export default function LandingPage({ onEnter, onNavigate }) {
  const calm = useCalm();
  const rootRef = useRef(null);
  const [exiting, setExiting] = useState(false);
  const [at, setAt] = useState(0);
  const [typed, setTyped] = useState('');
  const daily = useDailyGames();
  const game = daily.hero[at % daily.hero.length];
  const line = typed.trim() || DEFAULT_LINE;
  const { mode, sceneRef } = useStage({ rootRef, game, line, calm });

  usePageMeta('landing');

  // Fetch the chat while the visitor reads, so asking opens it at once; not
  // before the landing itself is in, when it would share the phone's line.
  useEffect(() => {
    let timer;
    const warm = () => {
      timer = setTimeout(() => {
        import('./codex/CodexShell').catch(() => {});
        import('./InfoPage').catch(() => {});
      }, WARM_DELAY_MS);
    };
    if (document.readyState === 'complete') warm();
    else window.addEventListener('load', warm, { once: true });
    return () => { window.removeEventListener('load', warm); clearTimeout(timer); };
  }, []);

  // The info pages open on the last game seen here.
  useEffect(() => {
    if (game.accentReady === false) return;
    try {
      sessionStorage.setItem(GAME_KEY, JSON.stringify({ appid: game.appid, name: game.name, accent: game.accent, hero: game.hero }));
    } catch { /* per-visit nicety only */ }
  }, [game]);

  // Into the chat. A question asked here is asked there; a command is left in
  // the bar to finish. Only which control was used is tracked, never the text.
  const start = useCallback((question = '', { draft = false, from = 'ask' } = {}) => {
    if (exiting) return;
    track('press_start', { from: question ? from : 'button' });
    try {
      if (question) sessionStorage.setItem(draft ? 'gg.startDraft' : 'gg.startAsk', question.slice(0, 200));
    } catch { /* storage blocked: the chat just opens empty */ }
    if (calm) { onEnter(); return; }
    setExiting(true);
    setTimeout(onEnter, EXIT_MS);
  }, [calm, exiting, onEnter]);

  const next = useCallback(() => setAt(i => i + 1), []);
  const section = (id) => () => scrollToId(id);
  const links = [
    { label: 'How it works', onClick: section('how') },
    { label: 'Spoiler Shield', onClick: section('shield') },
    { label: 'Discord', onClick: section('watchtower') },
    { label: 'Plans', href: pathForView('upgrade'), onClick: () => onNavigate?.('upgrade') },
    { label: 'About', href: pathForView('about'), onClick: () => onNavigate?.('about') },
  ];
  const cart = { game, line, sceneRef, onNext: next, onAsk: start, onType: setTyped };

  return (
    <div ref={rootRef} className={`site s-landing is-${mode}${exiting ? ' is-exiting' : ''}${calm ? ' is-calm' : ''}`}>
      <a className="s-skip" href="#main" onClick={(e) => { e.preventDefault(); scrollToId('main'); }}>Skip to content</a>
      <canvas className="s-gl" aria-hidden="true" />
      <SiteNav links={links} onBrand={() => scrollToId('main')} cta={{ label: 'Open GameGuide', onClick: () => start() }} />
      <main id="main">
        <Hero {...cart} />
        <Safe name="games"><GamesSection games={daily.hero} today={daily.source === 'steam'} onAsk={start} /></Safe>
        <Safe name="kit"><KitSection onAsk={start} /></Safe>
        <Safe name="shield"><ShieldSection /></Safe>
        <Safe name="discord"><DiscordSection /></Safe>
        <Closing {...cart} />
      </main>
      <SiteFooter onNavigate={onNavigate} />
      <div className="s-curtain" aria-hidden="true" />
    </div>
  );
}
