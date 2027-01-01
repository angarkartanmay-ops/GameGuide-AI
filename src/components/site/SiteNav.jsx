import React, { useEffect, useId, useRef, useState } from 'react';
import { Menu, X } from 'lucide-react';
import BrandMark from '../BrandMark';

const modified = (e) => e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;

/**
 * One entry of the bar or the sheet. A link with an `href` (a page: /about) is
 * a real anchor, so it can be followed and opened in a new tab, and a plain
 * click is handled in the app; one without (a jump within the landing) is a button.
 */
function NavItem({ link, className, onActivate }) {
  const current = link.current ? 'page' : undefined;
  if (link.href) {
    return (
      <a
        href={link.href}
        className={className}
        aria-current={current}
        onClick={(e) => {
          if (e.defaultPrevented || modified(e)) return;
          e.preventDefault();
          onActivate();
        }}
      >
        {link.label}
      </a>
    );
  }
  return (
    <button type="button" className={className} onClick={onActivate} aria-current={current}>
      {link.label}
    </button>
  );
}

/**
 * The site's top bar: brand, links and a call to action. It sits on the page
 * at first and becomes a floating paper strip once you scroll. Below 900px
 * the links move into a full-screen sheet.
 */
export default function SiteNav({ links, onBrand, cta }) {
  const [scrolled, setScrolled] = useState(false);
  const [open, setOpen] = useState(false);
  const menuBtnRef = useRef(null);
  const sheetRef = useRef(null);
  const sheetId = useId();

  useEffect(() => {
    const apply = () => setScrolled(window.scrollY > 24);
    apply();
    window.addEventListener('scroll', apply, { passive: true });
    return () => window.removeEventListener('scroll', apply);
  }, []);

  // Sheet: Esc closes, focus moves in on open and back to the button on close.
  useEffect(() => {
    if (!open) return undefined;
    const trigger = menuBtnRef.current;
    sheetRef.current?.querySelector('button, a')?.focus();
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
      if (e.key === 'Tab' && sheetRef.current) {
        const items = [...sheetRef.current.querySelectorAll('button, a')];
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      // Only reclaim focus if it was lost with the sheet — a link that moved
      // focus to its section keeps it there.
      const lost = !document.activeElement || document.activeElement === document.body;
      if (lost) trigger?.focus({ preventScroll: true });
    };
  }, [open]);

  const run = (fn) => () => { setOpen(false); fn?.(); };

  return (
    <header className={`s-nav${scrolled ? ' is-scrolled' : ''}${open ? ' is-open' : ''}`}>
      <div className="s-nav__inner">
        <button type="button" className="s-brand" onClick={onBrand} aria-label="GameGuide home">
          <BrandMark size={24} />
          <span className="s-brand__name">GameGuide</span>
        </button>

        <nav className="s-nav__links" aria-label="Primary">
          {links.map((l) => (
            <NavItem key={l.label} link={l} className="s-nav__link" onActivate={() => l.onClick?.()} />
          ))}
        </nav>

        <div className="s-nav__end">
          {cta && (
            <button type="button" className="s-btn s-btn--sm s-btn--primary s-nav__cta" onClick={cta.onClick}>
              {cta.label}
            </button>
          )}
          <button
            ref={menuBtnRef}
            type="button"
            className="s-nav__menu"
            aria-expanded={open}
            aria-controls={sheetId}
            aria-label={open ? 'Close menu' : 'Open menu'}
            onClick={() => setOpen(o => !o)}
          >
            {open ? <X size={20} /> : <Menu size={20} />}
          </button>
        </div>
      </div>

      {open && (
        <div ref={sheetRef} id={sheetId} className="s-sheet" role="dialog" aria-modal="true" aria-label="Menu">
          <ul className="s-sheet__list">
            {links.map((l) => (
              <li key={l.label}>
                <NavItem link={l} className="s-sheet__link" onActivate={run(l.onClick)} />
              </li>
            ))}
          </ul>
          {cta && (
            <button type="button" className="s-btn s-btn--primary s-sheet__cta" onClick={run(cta.onClick)}>
              {cta.label}
            </button>
          )}
          <button type="button" className="s-sheet__close" onClick={() => setOpen(false)}>Close</button>
        </div>
      )}
    </header>
  );
}
