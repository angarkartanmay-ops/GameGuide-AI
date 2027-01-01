import React from 'react';
import { ArrowDown } from 'lucide-react';
import { BEATS } from '../../site/beats';
import { SAMPLE_QUESTIONS } from '../../site/sampleQuestions';
import AskForm from './AskForm';
import Hang from './Hang';

/**
 * The first screen and the walk that follows it. The stage is pinned while
 * the page scrolls past; the 3D layer behind it moves through the level and
 * the captions come and go with it (useStage). Without 3D the same captions
 * are simply laid out below the first screen.
 */
export default function Hero({ game, line, sceneRef, onNext, onAsk, onType }) {
  return (
    <section className="s-ride" aria-labelledby="hero-title">
      <span id="how" className="s-ride__mark" />
      <div className="s-stage">
        <div className="s-hero">
          <div className="s-say">
            <h1 id="hero-title">Ask anything about any game.</h1>
            <p className="s-say__sub">Live answers from wikis, patch notes and the web. No spoilers past where you are.</p>
            <AskForm placeholder="Stuck on a boss? Say which one" onAsk={onAsk} onType={onType} />
            <div className="s-tries" role="group" aria-label="Or try one of these">
              {SAMPLE_QUESTIONS.map((q) => (
                <button key={q} type="button" onClick={() => onAsk(q)}>{q}</button>
              ))}
            </div>
          </div>
          <Hang game={game} line={line} sceneRef={sceneRef} onNext={onNext} />
        </div>
        <p className="s-walk" aria-hidden="true">Scroll to start the level <ArrowDown size={18} /></p>
        <h2 className="sr-only">How it works</h2>
        <ol className="s-beats">
          {BEATS.map((b) => (
            <li key={b.title}>
              <h3>{b.title}</h3>
              <p>{b.text}</p>
              {b.code && <code>{b.code}</code>}
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
