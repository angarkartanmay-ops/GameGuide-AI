import React, { useId, useState } from 'react';

/** The question box on the first and last screens. Sends you into the chat with it asked. */
export default function AskForm({ placeholder, onAsk, onType }) {
  const id = useId();
  const [text, setText] = useState('');
  return (
    <form
      className="s-askform"
      onSubmit={(e) => { e.preventDefault(); onAsk(text.trim()); }}
    >
      <label htmlFor={id}>Your question</label>
      <div className="s-askform__row">
        <input
          id={id}
          value={text}
          maxLength={200}
          autoComplete="off"
          enterKeyHint="go"
          placeholder={placeholder}
          onChange={(e) => { setText(e.target.value); onType?.(e.target.value); }}
        />
        <button type="submit" className="s-btn s-btn--gem">Ask</button>
      </div>
    </form>
  );
}
