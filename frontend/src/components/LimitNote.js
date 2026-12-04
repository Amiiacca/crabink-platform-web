import React from 'react';
import { useLimitReached } from '../lib/limitFeedback';

export const LIMIT_MESSAGE = 'Limit of characters reached';

/**
 * "Limit of characters reached" under (or beside) the field with id `htmlFor`,
 * shown after an attempt to type or paste past its maxLength and cleared once the
 * text is shorter again. The watcher in lib/limitFeedback.js drives it.
 */
export default function LimitNote({ htmlFor, floating = false }) {
  const reached = useLimitReached(htmlFor);
  return (
    <span className={`limit-note ${floating ? 'floating' : ''}`.trim()} role="status" aria-live="polite">
      {reached ? LIMIT_MESSAGE : ''}
    </span>
  );
}
