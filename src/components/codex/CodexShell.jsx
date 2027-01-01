import React, { useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import BrandMark from '../BrandMark';
import ThemeSelector from '../ThemeSelector';
import UserProfile from '../UserProfile';
import ChatContainer from '../ChatContainer';
import ChatInput from '../ChatInput';
import PriceBadge from '../PriceBadge';
import LoadingScreen from '../LoadingScreen';
import FeedbackButton from '../FeedbackButton';
import InstallButton from '../InstallButton';
import NavLink from '../NavLink';
import ContextPill from './ContextPill';
import GamePanel from './GamePanel';
import StealthSweep from './StealthSweep';
import useGameAmbience from '../../hooks/useGameAmbience';
import usePageMeta from '../../site/usePageMeta';
import { vivid } from '../../utils/accent';
import { latestSpoilerMeta } from '../../utils/gameContext';
import '../../styles/codex.css';

/**
 * The chat screen: the same world as the landing. Answers are lit screens in
 * the dark, the question box stands on the grid, and the game being
 * talked about is the cartridge in the slot, its colour carried through the
 * screen. Owns layout only: conversation state lives in useChat
 * (App), game art in useGameAmbience.
 */
export default function CodexShell({
  user, chat, theme, onThemeChange, onHome, navigate, showLoader, exitingLoader,
}) {
  const {
    messages, isLoading, sendMessage, cancelRequest, retryAnswer, intel,
    priceActive, priceData, dismissPrice, SLASH_COMMANDS, stealthMode, stealthFx, streamStage,
    commandPending,
  } = chat;
  const inputRef = useRef(null);
  usePageMeta('chat');

  const ambience = useGameAmbience({ messages, streamStage, isLoading, stealthMode });
  const spoiler = latestSpoilerMeta(messages);

  // Stable across renders so memoised messages don't re-render per token.
  const sendRef = useRef(sendMessage);
  const retryRef = useRef(retryAnswer);
  useLayoutEffect(() => { sendRef.current = sendMessage; retryRef.current = retryAnswer; });
  const ask = useCallback((q) => sendRef.current(q, []), []);
  const retry = useCallback((id) => retryRef.current(id), []);
  const draft = useCallback((t) => inputRef.current?.setDraft(t), []);
  const attach = useCallback(() => inputRef.current?.openFilePicker(), []);

  // A command picked on the landing arrives as a one-shot draft: typed into the
  // bar for the player to finish, never sent on their behalf.
  useEffect(() => {
    let text = null;
    try {
      text = sessionStorage.getItem('gg.startDraft');
      sessionStorage.removeItem('gg.startDraft');
    } catch { /* storage blocked: nothing was stashed either */ }
    if (text && text.length <= 200) inputRef.current?.setDraft(text);
  }, []);

  // A question asked on the landing is asked here, once the chat can take it:
  // the splash is gone and any saved conversation has loaded.
  useEffect(() => {
    if (showLoader || isLoading) return;
    let text = null;
    try {
      text = sessionStorage.getItem('gg.startAsk');
      sessionStorage.removeItem('gg.startAsk');
    } catch { /* storage blocked: nothing was stashed either */ }
    if (text && text.trim() && text.length <= 200) ask(text.trim());
  }, [showLoader, isLoading, ask]);

  // Someone who opens the chat on a laptop is there to type: once the splash
  // is gone, the cursor is already in the bar. Touch screens are left alone;
  // focusing would raise the keyboard over the empty state before anyone
  // chose to type (a draft from the landing focuses the bar itself).
  useEffect(() => {
    if (showLoader) return;
    if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return;
    inputRef.current?.focus();
  }, [showLoader]);

  // The panel belongs to a conversation about a game; Stealth keeps none.
  const panel = !!ambience.name && !stealthMode && messages.length > 0;
  const style = ambience.accent ? { '--codex-accent': vivid(ambience.accent) } : undefined;

  return (
    <div className={`codex${stealthMode ? ' is-stealth' : ''}${panel ? ' has-panel' : ''}`} style={style}>
      {showLoader && <LoadingScreen isExiting={exitingLoader} />}
      {stealthFx && <StealthSweep key={stealthFx.id} dir={stealthFx.dir} />}

      <header className="cx-top">
        <button type="button" className="cx-brand" onClick={onHome} aria-label="GameGuide — return to home">
          <BrandMark size={30} />
          <span className="cx-brand__name">GameGuide</span>
        </button>
        <ContextPill
          stealth={stealthMode}
          game={ambience.name}
          spoiler={spoiler}
        />
        <div className="cx-top__end">
          <ThemeSelector currentTheme={theme} onThemeChange={onThemeChange} />
          <UserProfile />
        </div>
      </header>

      {/* Persistent incognito cue. The /stealth confirmation scrolls away; a
          user who can't tell whether they're being recorded has no privacy
          guarantee. */}
      {stealthMode && (
        <div className="cx-stealth" role="status" aria-live="polite">
          <span className="cx-stealth__rec" aria-hidden="true" />
          <span className="cx-stealth__kicker">Off the record</span>
          <span className="cx-stealth__text">Nothing here is saved, learned or logged.</span>
          <button type="button" className="cx-stealth__leave" onClick={() => ask('/stealth')} disabled={isLoading}>
            Leave<span className="cx-stealth__leave-hint"> and discard</span>
          </button>
        </div>
      )}

      <div className="cx-body">
      <main className="cx-main">
        <ChatContainer
          messages={messages}
          isLoading={isLoading}
          streamStage={streamStage}
          onFollowUpClick={ask}
          onRetry={retry}
          gameName={ambience.name}
          intel={intel}
          onAsk={ask}
          onDraft={draft}
          onAttach={attach}
          stealthMode={stealthMode}
        />
      </main>
      {panel && (
        <GamePanel game={ambience.name} cover={ambience.cover} accent={ambience.accent} spoiler={spoiler} onAsk={ask} onDraft={draft} disabled={isLoading} />
      )}
      </div>

      <div className="cx-dock">
      <div className="cx-dock__in">
        {/* Keyed by the game, so a new lookup opens collapsed. */}
        {priceActive && (
          <PriceBadge key={priceData[0]?.title || 'price'} priceData={priceData} onDismiss={dismissPrice} />
        )}
        <ChatInput
          ref={inputRef}
          onSendMessage={sendMessage}
          onCancel={cancelRequest}
          isLoading={isLoading}
          busy={commandPending}
          quickCommands={messages.length > 0}
          SLASH_COMMANDS={SLASH_COMMANDS}
          stealthMode={stealthMode}
          gameName={ambience.name}
        />
        <nav className="cx-foot" aria-label="Site">
          <NavLink view="about" onNavigate={navigate}>About</NavLink>
          <NavLink view="terms" onNavigate={navigate}>Terms</NavLink>
          <NavLink view="contacts" onNavigate={navigate}>Contact</NavLink>
          <InstallButton />
          <FeedbackButton sessionId={user?.id || null} inline />
          <span>© 2026 GameGuide-AI</span>
        </nav>
      </div>
      </div>
    </div>
  );
}
