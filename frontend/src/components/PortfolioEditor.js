import React, { useState } from 'react';
import {
  IMAGE_ACCEPT, MAX_ARTIST_BODY_BYTES, MAX_PORTFOLIO_IMAGE_CHARS, fileToPortfolioImage, isDataImage, titleFromFileName,
} from '../lib/images';
import { CATEGORIES } from '../lib/marketplace';
import { safeHttpUrl, safeImageSrc } from '../lib/url';
import { ZoomableImage } from './Lightbox';
import InfoTip from './InfoTip';
import LimitNote from './LimitNote';
import { useToast } from './Toast';

export const PORTFOLIO_HELP = {
  mediums: 'The artistic mediums or tools you work in, such as digital painting, watercolor, ink, or 3D sculpting.',
  tags: 'Extra keywords that describe what you make—like anime, fantasy, chibi, or cozy backgrounds—so buyers can find you.',
  pieces: 'Show your best work. Upload an image from your device (PNG, JPEG, WebP or GIF up to 10 MB; it is resized for the web) or paste the web address of an image you host elsewhere.',
  links: 'If you have your own webpage, Carrd, or social gallery to display more of your work, feel free to share it here.',
};

const SAMPLE_KEYS = [
  '_id', 'title', 'description', 'imageUrl', 'thumbnailUrl', 'medium', 'tags',
  'createdYear', 'dimensions', 'isFeatured', 'isNsfw', 'displayOrder',
];
const CATEGORY_TAGS = new Set(CATEGORIES.map((c) => c.tag));
const splitList = (text) => [...new Set(text.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];
let nextKey = 0;
const newKey = () => {
  nextKey += 1;
  return `row-${nextKey}`;
};
const kb = (chars) => Math.max(1, Math.round((chars * 0.75) / 1024));

/**
 * Editable copy of a showcase. Fields this editor does not show are carried through
 * untouched. `deviceDrafts` are pieces an older version kept only in this browser;
 * they come back as ordinary pieces, published the next time the portfolio is saved.
 */
export function draftFromShowcase(showcase, deviceDrafts = []) {
  const tags = showcase?.tags || [];
  return {
    styles: tags.filter((t) => CATEGORY_TAGS.has(t)),
    tags: tags.filter((t) => !CATEGORY_TAGS.has(t)).join(', '),
    mediums: (showcase?.mediums || []).join(', '),
    samples: [
      ...(showcase?.portfolioSamples || []).map((s) => ({ ...s, key: newKey() })),
      ...deviceDrafts
        .filter((d) => d.localImage.length <= MAX_PORTFOLIO_IMAGE_CHARS)
        .map((d) => ({ title: d.title, medium: d.medium, isNsfw: d.isNsfw, imageUrl: d.localImage, key: newKey() })),
    ],
    links: (showcase?.socialLinks || []).map((l) => ({ ...l, key: newKey() })),
  };
}

export function showcaseFromDraft(draft) {
  return {
    mediums: splitList(draft.mediums),
    tags: [...new Set([...draft.styles, ...splitList(draft.tags)])],
    // The API replaces the whole list, so every sample is always sent back.
    portfolioSamples: draft.samples.map((s) => {
      const out = {};
      SAMPLE_KEYS.forEach((k) => {
        if (s[k] !== undefined && s[k] !== null) out[k] = s[k];
      });
      return { ...out, title: s.title.trim(), imageUrl: s.imageUrl.trim(), medium: s.medium.trim() };
    }),
    socialLinks: draft.links.map((l) => ({ platform: l.platform.trim(), url: l.url.trim() })),
  };
}

/** Size of a profile request body, checked against the API's 4 MB artist limit. */
export function bodyTooLarge(body) {
  const bytes = new Blob([JSON.stringify(body)]).size;
  return bytes > MAX_ARTIST_BODY_BYTES ? Math.round((bytes / (1024 * 1024)) * 10) / 10 : 0;
}

function LabelWithTip({ htmlFor, children, tipId, tip, tipLabel }) {
  return (
    <span className="label-with-tip">
      <label htmlFor={htmlFor}>{children}</label>
      <InfoTip id={tipId} text={tip} label={tipLabel} />
    </span>
  );
}

function LegendWithTip({ children, tipId, tip, tipLabel }) {
  return (
    <legend className="label-with-tip">
      <span>{children}</span>
      <InfoTip id={tipId} text={tip} label={tipLabel} />
    </legend>
  );
}

function FileButton({ label, busy, onFile, describedBy, className = 'btn-secondary' }) {
  return (
    <label className={`btn ${className} btn-sm file-button ${busy ? 'is-busy' : ''}`}>
      {busy ? 'Preparing…' : label}
      <input
        type="file"
        accept={IMAGE_ACCEPT}
        disabled={busy}
        aria-describedby={describedBy}
        onChange={(e) => {
          const [file] = e.target.files;
          e.target.value = ''; // the same file can be chosen again
          if (file) onFile(file);
        }}
      />
    </label>
  );
}

export default function PortfolioEditor({ draft, onChange }) {
  const toast = useToast();
  const [preparing, setPreparing] = useState(null); // row key, or 'new'
  const set = (patch) => onChange({ ...draft, ...patch });
  const updateRow = (list, key, patch) => set({
    [list]: draft[list].map((row) => (row.key === key ? { ...row, ...patch } : row)),
  });
  const removeRow = (list, key) => set({ [list]: draft[list].filter((row) => row.key !== key) });

  /** Resizes a chosen file to a web-sized JPEG, then hands it to `apply`. */
  async function readFile(file, rowKey, apply) {
    setPreparing(rowKey);
    try {
      apply(await fileToPortfolioImage(file));
    } catch (err) {
      toast.error(err.message, { title: 'That image didn’t work' });
    } finally {
      setPreparing(null);
    }
  }

  return (
    <div className="stack editor">
      <fieldset className="plain-fieldset">
        <legend>What do you make?</legend>
        <p className="caption">Pick every style you offer so people can find you when browsing.</p>
        <div className="row">
          {CATEGORIES.map((c) => {
            const on = draft.styles.includes(c.tag);
            return (
              <button
                key={c.id}
                type="button"
                aria-pressed={on}
                className={`category-pill ${on ? 'active' : ''}`}
                onClick={() => set({ styles: on ? draft.styles.filter((t) => t !== c.tag) : [...draft.styles, c.tag] })}
              >
                {c.label}
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="grid-2">
        <div className="field">
          <LabelWithTip htmlFor="pf-mediums" tipId="pf-mediums-help" tip={PORTFOLIO_HELP.mediums} tipLabel="About mediums">
            Mediums, separated by commas
          </LabelWithTip>
          <input id="pf-mediums" className="input" value={draft.mediums} onChange={(e) => set({ mediums: e.target.value })} placeholder="digital painting, ink" />
        </div>
        <div className="field">
          <LabelWithTip htmlFor="pf-tags" tipId="pf-tags-help" tip={PORTFOLIO_HELP.tags} tipLabel="About other tags">
            Other tags, separated by commas
          </LabelWithTip>
          <input id="pf-tags" className="input" value={draft.tags} onChange={(e) => set({ tags: e.target.value })} placeholder="fantasy, chibi" />
        </div>
      </div>

      <fieldset className="plain-fieldset">
        <LegendWithTip tipId="pf-pieces-help" tip={PORTFOLIO_HELP.pieces} tipLabel="About portfolio pieces">Portfolio pieces</LegendWithTip>
        <p className="caption" id="pf-image-hint">
          Choose an image from your device (PNG, JPEG, WebP or GIF up to 10 MB, resized to at most 1200px) or paste
          an image’s web address (https://).
        </p>
        {draft.samples.map((s, i) => {
          const uploaded = isDataImage(s.imageUrl);
          return (
            <div key={s.key} className="sample-row">
              <div className="sample-thumb">
                <ZoomableImage src={safeImageSrc(s.imageUrl)} alt={s.title || `Piece ${i + 1}`} title={s.title || `Piece ${i + 1}`} caption={s.medium} />
              </div>
              <div className="sample-fields">
                <div className="field">
                  <label htmlFor={`${s.key}-title`}>Title of piece {i + 1}</label>
                  <input id={`${s.key}-title`} className="input" required maxLength={120} value={s.title} onChange={(e) => updateRow('samples', s.key, { title: e.target.value })} />
                  <LimitNote htmlFor={`${s.key}-title`} />
                </div>
                <div className="field">
                  <label htmlFor={`${s.key}-medium`}>Medium</label>
                  <input id={`${s.key}-medium`} className="input" required maxLength={60} value={s.medium} onChange={(e) => updateRow('samples', s.key, { medium: e.target.value })} />
                  <LimitNote htmlFor={`${s.key}-medium`} />
                </div>
                <div className="field wide">
                  {uploaded ? (
                    <>
                      <span className="field-label">Image</span>
                      <div className="uploaded-image" role="group" aria-label={`Image for piece ${i + 1}`}>
                        <span className="chip chip-success">Uploaded from your device</span>
                        <span className="caption">{kb(s.imageUrl.length)} KB</span>
                        <FileButton
                          label="Replace file"
                          className="btn-tertiary"
                          busy={preparing === s.key}
                          describedBy="pf-image-hint"
                          onFile={(file) => readFile(file, s.key, (imageUrl) => updateRow('samples', s.key, { imageUrl, thumbnailUrl: undefined }))}
                        />
                        <button type="button" className="link-button" onClick={() => updateRow('samples', s.key, { imageUrl: '', thumbnailUrl: undefined })}>
                          Use a web address instead
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <label htmlFor={`${s.key}-url`}>Image address</label>
                      <div className="url-with-file">
                        <input
                          id={`${s.key}-url`}
                          className="input"
                          type="url"
                          required
                          pattern="[Hh][Tt][Tt][Pp][Ss]?://.+"
                          title="A web address starting with https://, or choose a file instead"
                          value={s.imageUrl}
                          onChange={(e) => updateRow('samples', s.key, {
                            imageUrl: e.target.value,
                            thumbnailUrl: undefined, // an old thumbnail would no longer match
                          })}
                          placeholder="https://"
                        />
                        <FileButton
                          label="Choose file"
                          busy={preparing === s.key}
                          describedBy="pf-image-hint"
                          onFile={(file) => readFile(file, s.key, (imageUrl) => updateRow('samples', s.key, { imageUrl, thumbnailUrl: undefined }))}
                        />
                      </div>
                    </>
                  )}
                </div>
                <div className="row wide">
                  <label className="check-label">
                    <input type="checkbox" checked={Boolean(s.isNsfw)} onChange={(e) => updateRow('samples', s.key, { isNsfw: e.target.checked })} />
                    Mature piece
                  </label>
                  <button type="button" className="btn btn-tertiary btn-sm" onClick={() => removeRow('samples', s.key)}>
                    Remove piece {i + 1}
                  </button>
                </div>
              </div>
            </div>
          );
        })}
        <div className="row">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={draft.samples.length >= 50}
            onClick={() => set({ samples: [...draft.samples, { key: newKey(), title: '', medium: '', imageUrl: '' }] })}
          >
            Add a piece
          </button>
          {draft.samples.length < 50 && (
            <FileButton
              label="Add from device"
              busy={preparing === 'new'}
              describedBy="pf-image-hint"
              onFile={(file) => readFile(file, 'new', (imageUrl) => set({
                samples: [...draft.samples, { key: newKey(), title: titleFromFileName(file.name), medium: '', imageUrl }],
              }))}
            />
          )}
        </div>
      </fieldset>

      <fieldset className="plain-fieldset">
        <LegendWithTip tipId="pf-links-help" tip={PORTFOLIO_HELP.links} tipLabel="About links to your work">Links to your work</LegendWithTip>
        {draft.links.map((l, i) => (
          <div key={l.key} className="link-row">
            <div className="field">
              <label htmlFor={`${l.key}-p`}>Site {i + 1}</label>
              <input id={`${l.key}-p`} className="input" required maxLength={40} value={l.platform} onChange={(e) => updateRow('links', l.key, { platform: e.target.value })} placeholder="Portfolio site" />
              <LimitNote htmlFor={`${l.key}-p`} />
            </div>
            <div className="field">
              <label htmlFor={`${l.key}-u`}>Address</label>
              <input
                id={`${l.key}-u`}
                className="input"
                type="url"
                required
                pattern="[Hh][Tt][Tt][Pp][Ss]?://.+"
                title="A web address starting with https://"
                value={l.url}
                onChange={(e) => updateRow('links', l.key, { url: e.target.value })}
                placeholder="https://"
              />
            </div>
            <button type="button" className="btn btn-tertiary btn-sm" onClick={() => removeRow('links', l.key)}>
              Remove link {i + 1}
            </button>
          </div>
        ))}
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={draft.links.length >= 10}
          onClick={() => set({ links: [...draft.links, { key: newKey(), platform: '', url: '' }] })}
        >
          Add a link
        </button>
      </fieldset>
    </div>
  );
}

/** The application asks for at least one real piece or link. */
export function hasPortfolio(draft) {
  return draft.samples.some((s) => safeImageSrc(s.imageUrl)) || draft.links.some((l) => safeHttpUrl(l.url));
}
