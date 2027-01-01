import React from 'react';
import AskForm from './AskForm';
import Hang from './Hang';
import LiveCount from './LiveCount';

/** The last screen: the same grid, the same cartridge, one more chance to ask. */
export default function Closing({ game, line, sceneRef, onNext, onAsk, onType }) {
  return (
    <section id="start" className="s-last" aria-labelledby="start-title">
      <div className="s-hero">
        <div className="s-say">
          <h2 id="start-title">What are you stuck on?</h2>
          <p className="s-say__sub">Free on the web. Sign in only if you want your history kept.</p>
          <AskForm placeholder="The boss, the build, the door that won’t open" onAsk={onAsk} onType={onType} />
          <LiveCount />
        </div>
        <Hang game={game} line={line} sceneRef={sceneRef} onNext={onNext} />
      </div>
    </section>
  );
}
