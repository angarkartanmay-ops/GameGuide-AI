import React, { useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import { LINKS } from '../../site/links';
import { HOW_DEMO } from '../../site/showcase';
import BrandMark from '../BrandMark';

const LATE = 'he turns out to be Morgott, the Omen King, in disguise';

/** The bot in a server: the same answers, the same covered spoilers, and patch notes posted for you. */
export default function DiscordSection() {
  const [open, setOpen] = useState(false);
  return (
    <section id="watchtower" className="s-discord" aria-labelledby="discord-title">
      <div>
        <h2 id="discord-title">Bring it to your server</h2>
        <p>
          Mention it in Discord for the same answers. Name a game with <code>/watch add</code> and it posts the patch
          notes, summarised, and the best deals as they happen.
        </p>
        <p className="s-discord__cta">
          <a className="s-btn s-btn--gem" href={LINKS.discordInvite} target="_blank" rel="noopener noreferrer">Add to Discord</a>
          <a className="s-btn s-btn--line" href={LINKS.topgg} target="_blank" rel="noopener noreferrer">See it on top.gg <ArrowUpRight size={18} aria-hidden="true" /></a>
        </p>
      </div>
      <figure className="s-chat">
        <div className="s-chat__card">
          <p className="s-chat__who">Mira</p>
          <p><b>@GameGuide</b> {HOW_DEMO.question.charAt(0).toLowerCase() + HOW_DEMO.question.slice(1)}</p>
        </div>
        <div className="s-chat__card is-bot">
          <p className="s-chat__who"><BrandMark size={22} /> GameGuide</p>
          <p>
            {HOW_DEMO.gist} Later on,{' '}
            <button type="button" className={`s-bar${open ? ' is-open' : ''}`} aria-expanded={open} onClick={() => setOpen(o => !o)}>
              {open ? `${LATE}.` : <><span className="sr-only">Spoiler, covered. Press to look.</span><span aria-hidden="true" data-blank={LATE.replace(/\S/g, '\u2007')} /></>}
            </button>
          </p>
          <p className="s-chat__note">Spoilers hidden past: {HOW_DEMO.where}</p>
        </div>
        <figcaption>An example reply. Press the bar to look.</figcaption>
      </figure>
    </section>
  );
}
