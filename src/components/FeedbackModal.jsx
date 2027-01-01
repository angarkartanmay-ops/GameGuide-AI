import React, { useState, useRef, useCallback, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X, Star, Camera, Upload, Check, Loader2, Copy, ExternalLink } from 'lucide-react';
import { submitFeedback, buildShareUrl, captureScreenshot } from '../services/feedbackService';

const CATEGORIES = [
  { id: 'bug', label: 'Something broke' },
  { id: 'feature', label: 'An idea' },
  { id: 'ux', label: 'The design' },
  { id: 'ai', label: 'An answer' },
  { id: 'general', label: 'Something else' },
];

const RATING_LABELS = ['', 'Terrible', 'Bad', 'Okay', 'Good', 'Excellent'];

export default function FeedbackModal({ isOpen, onClose, sessionId }) {
  // Form state
  const [rating, setRating]         = useState(0);
  const [hoverRating, setHoverRating] = useState(0);
  const [category, setCategory]     = useState('general');
  const [message, setMessage]       = useState('');
  const [screenshot, setScreenshot] = useState(null); // base64 dataUrl
  const [screenshotName, setScreenshotName] = useState('');

  // UI state
  const [phase, setPhase]     = useState('form'); // 'form' | 'submitting' | 'success' | 'error'
  const [shareUrl, setShareUrl]   = useState('');
  const [copyDone, setCopyDone]   = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [dragOver, setDragOver]   = useState(false);
  const [errorMsg, setErrorMsg]   = useState('');

  const fileInputRef   = useRef(null);
  const textareaRef    = useRef(null);
  const overlayRef     = useRef(null);

  // Reset form when modal opens
  useEffect(() => {
    if (isOpen) {
      setRating(0);
      setHoverRating(0);
      setCategory('general');
      setMessage('');
      setScreenshot(null);
      setScreenshotName('');
      setPhase('form');
      setShareUrl('');
      setCopyDone(false);
      setErrorMsg('');
    }
  }, [isOpen]);

  // Focus textarea when form mounts
  useEffect(() => {
    if (isOpen && phase === 'form') {
      setTimeout(() => textareaRef.current?.focus(), 120);
    }
  }, [isOpen, phase]);

  // Close on Escape
  useEffect(() => {
    const handler = (e) => { if (e.key === 'Escape' && isOpen) onClose(); };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [isOpen, onClose]);

  // ── Screenshot handling ──────────────────────────────────────────────────
  const handleFileSelect = useCallback((file) => {
    if (!file || !file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = (e) => {
      setScreenshot(e.target.result);
      setScreenshotName(file.name);
    };
    reader.readAsDataURL(file);
  }, []);

  const handleCapture = useCallback(async () => {
    setCapturing(true);
    try {
      const dataUrl = await captureScreenshot();
      if (dataUrl) {
        setScreenshot(dataUrl);
        setScreenshotName('screen-capture.png');
      }
    } finally {
      setCapturing(false);
    }
  }, []);

  const handleDrop = useCallback((e) => {
    e.preventDefault();
    setDragOver(false);
    const file = e.dataTransfer.files?.[0];
    if (file) handleFileSelect(file);
  }, [handleFileSelect]);

  // ── Submit ───────────────────────────────────────────────────────────────
  const handleSubmit = useCallback(async (e) => {
    e.preventDefault();
    if (rating === 0) { textareaRef.current?.focus(); return; }
    setPhase('submitting');
    try {
      const result = await submitFeedback({
        rating,
        category,
        message,
        screenshotDataUrl: screenshot,
        sessionId,
      });
      const url = buildShareUrl(result.share_id);
      setShareUrl(url);
      setPhase('success');
    } catch (err) {
      console.error('Feedback error:', err);
      setErrorMsg(err.message || 'Something went wrong. Please try again.');
      setPhase('error');
    }
  }, [rating, category, message, screenshot, sessionId]);

  const handleCopyLink = useCallback(() => {
    navigator.clipboard.writeText(shareUrl).then(() => {
      setCopyDone(true);
      setTimeout(() => setCopyDone(false), 2000);
    });
  }, [shareUrl]);

  if (!isOpen) return null;

  const displayRating = hoverRating || rating;

  // Drawn on the screen itself, not inside the footer row its button sits in.
  return createPortal(
    <div
      className="fb-overlay"
      ref={overlayRef}
      onClick={(e) => { if (e.target === overlayRef.current) onClose(); }}
      role="dialog"
      aria-modal="true"
      aria-label="Send feedback"
    >
      <div className="fb-modal">
        {/* Header */}
        <div className="fb-header">
          <div>
            <h2 className="fb-title">Send feedback</h2>
            <p className="fb-subtitle">What worked, what didn&apos;t, what you want next.</p>
          </div>
          <button type="button" className="fb-close" onClick={onClose} aria-label="Close feedback">
            <X size={18} />
          </button>
        </div>

        {/* ── Form Phase ── */}
        {phase === 'form' && (
          <form className="fb-body" onSubmit={handleSubmit}>
            {/* Rating */}
            <div className="fb-section">
              <span className="fb-label" id="fb-rate">How is GameGuide so far?</span>
              <div className="fb-stars" role="group" aria-labelledby="fb-rate">
                {[1, 2, 3, 4, 5].map(n => (
                  <button
                    key={n}
                    type="button"
                    className={`fb-star ${n <= displayRating ? 'fb-star--lit' : ''}`}
                    onClick={() => setRating(n)}
                    onMouseEnter={() => setHoverRating(n)}
                    onMouseLeave={() => setHoverRating(0)}
                    aria-label={`Rate ${n} star${n > 1 ? 's' : ''}`}
                    aria-pressed={rating === n}
                  >
                    <Star size={28} fill={n <= displayRating ? 'currentColor' : 'none'} />
                  </button>
                ))}
                {displayRating > 0 && (
                  <span className="fb-star-label">{RATING_LABELS[displayRating]}</span>
                )}
              </div>
              {rating === 0 && (
                <span className="fb-hint">Pick a rating to send this.</span>
              )}
            </div>

            {/* Category */}
            <div className="fb-section">
              <span className="fb-label" id="fb-about">What is it about?</span>
              <div className="fb-categories" role="group" aria-labelledby="fb-about">
                {CATEGORIES.map(cat => (
                  <button
                    key={cat.id}
                    type="button"
                    className={`fb-cat-chip${category === cat.id ? ' fb-cat-chip--active' : ''}`}
                    aria-pressed={category === cat.id}
                    onClick={() => setCategory(cat.id)}
                  >
                    {cat.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Message */}
            <div className="fb-section">
              <label className="fb-label" htmlFor="fb-message">
                Tell us more
                <span className="fb-optional"> (optional)</span>
              </label>
              <textarea
                id="fb-message"
                ref={textareaRef}
                className="fb-textarea"
                placeholder="What were you doing, and what happened?"
                value={message}
                onChange={e => setMessage(e.target.value)}
                maxLength={2000}
                rows={4}
              />
              <span className="fb-char-count">{message.length}/2000</span>
            </div>

            {/* Screenshot */}
            <div className="fb-section">
              <span className="fb-label">Screenshot <span className="fb-optional">(optional)</span></span>

              {screenshot ? (
                <div className="fb-screenshot-preview">
                  <img src={screenshot} alt="Screenshot preview" className="fb-screenshot-img" />
                  <div className="fb-screenshot-overlay">
                    <span className="fb-screenshot-name">{screenshotName}</span>
                    <button
                      type="button"
                      className="fb-screenshot-remove"
                      onClick={() => { setScreenshot(null); setScreenshotName(''); }}
                    >
                      <X size={14} /> Remove
                    </button>
                  </div>
                </div>
              ) : (
                <div
                  className={`fb-drop-zone ${dragOver ? 'fb-drop-zone--active' : ''}`}
                  onDragOver={e => { e.preventDefault(); setDragOver(true); }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={handleDrop}
                >
                  <span className="fb-drop-text">Drop an image here, or</span>
                  <div className="fb-screenshot-actions">
                    <button
                      type="button"
                      className="fb-action-btn"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload size={16} aria-hidden="true" /> Choose a file
                    </button>
                    <button
                      type="button"
                      className="fb-action-btn"
                      onClick={handleCapture}
                      disabled={capturing}
                    >
                      {capturing
                        ? <><Loader2 size={14} className="fb-spin" /> Capturing…</>
                        : <><Camera size={16} aria-hidden="true" /> Capture the screen</>
                      }
                    </button>
                  </div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    aria-label="Upload screenshot image file"
                    tabIndex={-1}
                    onChange={e => handleFileSelect(e.target.files?.[0])}
                  />
                </div>
              )}
            </div>

            {/* ShareChat hint */}
            <p className="fb-sharechat-hint">You get a link to this feedback once it is sent.</p>

            {/* Footer */}
            <div className="fb-footer">
              <button type="button" className="fb-btn-secondary" onClick={onClose}>Cancel</button>
              <button
                type="submit"
                className="fb-btn-primary"
                disabled={rating === 0}
              >
                Send feedback
              </button>
            </div>
          </form>
        )}

        {/* ── Submitting Phase ── */}
        {phase === 'submitting' && (
          <div className="fb-state-screen" role="status">
            <Loader2 size={32} className="fb-spin" aria-hidden="true" />
            <p className="fb-state-title">Sending your feedback</p>
          </div>
        )}

        {/* ── Success Phase ── */}
        {phase === 'success' && (
          <div className="fb-state-screen" role="status">
            <p className="fb-state-title">Thank you. It&apos;s in.</p>
            <p className="fb-state-sub">It helps decide what gets built next.</p>

            {shareUrl && (
              <div className="fb-share-box">
                <p className="fb-share-label">Link to your feedback</p>
                <div className="fb-share-row">
                  <code className="fb-share-url">{shareUrl}</code>
                  <button className="fb-copy-btn" onClick={handleCopyLink}>
                    {copyDone ? <Check size={16} aria-hidden="true" /> : <Copy size={16} aria-hidden="true" />}
                    {copyDone ? 'Copied' : 'Copy'}
                  </button>
                  <a
                    href={shareUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="fb-open-btn"
                    aria-label="Open the link"
                  >
                    <ExternalLink size={15} />
                  </a>
                </div>
              </div>
            )}

            <button className="fb-btn-primary" type="button" onClick={onClose}>
              Done
            </button>
          </div>
        )}

        {/* ── Error Phase ── */}
        {phase === 'error' && (
          <div className="fb-state-screen">
            <p className="fb-state-title">That didn&apos;t send.</p>
            <p className="fb-state-sub">{errorMsg}</p>
            <div className="fb-state-actions">
              <button type="button" className="fb-btn-secondary" onClick={onClose}>Cancel</button>
              <button type="button" className="fb-btn-primary" onClick={() => setPhase('form')}>Try again</button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.querySelector('.codex') || document.body,
  );
}
