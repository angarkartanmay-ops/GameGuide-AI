import React, { useEffect, useState } from 'react';
import BrandMark from '../BrandMark';
import IntelFeed from './IntelFeed';
import { DEEP_AFTER_SECONDS, parseStreamStage, stageLabel } from '../../utils/gameContext';

// A clock on a two-second wait is noise; on a longer one it's reassurance.
const CLOCK_AFTER_SECONDS = 4;
const TILES = 9;

/**
 * The wait before the first word, as a level: a tile comes up for every source
 * that answers and the diamond hops onto it. Under it, what is happening now
 * and the sources themselves.
 *
 * When a turn takes the slow, careful path the server sends a `deep` stage;
 * past DEEP_AFTER_SECONDS without an answer the block says so on its own.
 */
export default function ResearchBlock({ streamStage, game, intel = [] }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const id = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  const { stage } = parseStreamStage(streamStage);
  // The deep stage is the last one before the answer streams (which unmounts
  // this block), and the clock only grows, so this never flips back.
  const isDeep = stage === 'deep' || seconds >= DEEP_AFTER_SECONDS;
  const label = isDeep ? 'Thinking in depth…' : (stageLabel(streamStage) || 'On it…');

  const at = Math.min(intel.length, TILES - 1);

  return (
    <section className="cx-entry cx-entry--ai cx-research" aria-label="Research in progress">
      <div className="cx-by">
        <BrandMark size={20} className="cx-by__mark is-live" />
        <span className="cx-by__name">{game ? `Scouting ${game}` : 'Scouting'}</span>
        {seconds >= CLOCK_AFTER_SECONDS && <span className="cx-research__clock" aria-hidden="true">{seconds}s</span>}
      </div>
      <div className="cx-level" aria-hidden="true" style={{ '--at': at }}>
        {Array.from({ length: TILES }, (_, i) => <span key={i} className={i <= at ? 'is-up' : undefined} />)}
        <i key={at} />
      </div>
      <p className="cx-research__stage" role="status" aria-live="polite">{label}</p>
      {isDeep && (
        <p className="cx-research__note">Checking the details so the answer is right. This one takes a little longer.</p>
      )}
      {intel.length > 0 && <IntelFeed rows={intel} />}
    </section>
  );
}
