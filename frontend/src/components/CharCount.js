import React from 'react';
import LimitNote from './LimitNote';

/**
 * Subtle "42 / 300" counter for a limited field. Link it to the field with
 * aria-describedby so screen readers hear it on focus (not on every keystroke).
 * With `fieldId`, "Limit of characters reached" appears beside it when needed.
 */
export default function CharCount({ id, count, max, fieldId }) {
  const over = count > max;
  const near = !over && count >= max * 0.9;
  return (
    <span className="char-count-wrap">
      {fieldId && <LimitNote htmlFor={fieldId} />}
      <span id={id} className={`char-count ${over ? 'over' : ''} ${near ? 'near' : ''}`.trim()}>
        {count.toLocaleString()} / {max.toLocaleString()}
        {over && <span className="visually-hidden"> characters, over the limit</span>}
        {!over && <span className="visually-hidden"> characters</span>}
      </span>
    </span>
  );
}
