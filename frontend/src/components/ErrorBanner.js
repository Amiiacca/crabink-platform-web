import React from 'react';

export default function ErrorBanner({ error, onDismiss }) {
  if (!error) return null;

  const status = error.status;
  const details = Array.isArray(error.details) ? error.details : [];

  return (
    <div className="alert alert-error" role="alert">
      <div className="row-between">
        <div>
          <strong>
            {status ? `Error ${status}` : 'Network error'}
            {error.code ? ` (${error.code})` : ''}:
          </strong>{' '}
          {error.message}
        </div>
        {onDismiss && (
          <button
            type="button"
            className="btn btn-tertiary btn-sm"
            onClick={onDismiss}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        )}
      </div>

      {error.hint && error.hint !== error.message && (
        <div style={{ fontSize: 12, opacity: 0.9 }}>{error.hint}</div>
      )}

      {details.length > 0 && (
        <ul style={{ margin: '4px 0 0 18px', padding: 0, fontSize: 12 }}>
          {details.map((d, idx) => (
            <li key={`${d.field}-${idx}`}>
              <code>{d.field}</code>: {d.issue}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
