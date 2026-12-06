// T20: modal cek pembaruan untuk admin. Pola ChangePasswordModal.
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, UpdateCheckResult } from '../api/client';
import { useLanguage } from '../i18n/LanguageContext';
import { DownloadIcon, XIcon, LoaderIcon } from './Icons';

interface Props {
  open: boolean;
  onClose: () => void;
}

const errorStyle: React.CSSProperties = {
  padding: '10px 14px',
  borderRadius: 8,
  background: 'rgba(239, 68, 68, 0.1)',
  border: '1px solid rgba(239, 68, 68, 0.25)',
  color: '#ef4444',
  fontSize: 13,
};

const rowStyle: React.CSSProperties = {
  display: 'flex',
  justifyContent: 'space-between',
  alignItems: 'center',
  gap: 12,
  fontSize: 13,
  color: 'var(--text-primary, #e8e8ea)',
};

export function UpdateCheckModal({ open, onClose }: Props) {
  const { t, language } = useLanguage();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setResult(null);
    setError(null);
    api.admin
      .checkUpdate()
      .then(r => {
        if (!cancelled) setResult(r);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error && err.message ? err.message : t('updateCheck.failed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="import-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className="import-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-check-modal-title"
        style={{ maxWidth: 420 }}
      >
        <header className="import-modal-header">
          <div className="import-modal-title-wrap">
            <DownloadIcon size={18} />
            <h2 id="update-check-modal-title" className="import-modal-title">
              {t('updateCheck.title')}
            </h2>
          </div>
          <button
            type="button"
            className="import-modal-close-btn"
            onClick={onClose}
            aria-label={t('updateCheck.close')}
          >
            <XIcon size={16} />
          </button>
        </header>

        <div style={{ padding: '4px 20px 20px', display: 'flex', flexDirection: 'column', gap: 12 }}>
          {error && <div style={errorStyle}>{error}</div>}
          {loading && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text-secondary, #999)' }}>
              <LoaderIcon size={16} />
              <span>{t('common.loading')}</span>
            </div>
          )}
          {result && (
            <>
              <div style={rowStyle}>
                <span style={{ color: 'var(--text-secondary, #999)' }}>{t('updateCheck.currentVersion')}</span>
                <span>v{result.currentVersion}</span>
              </div>
              <div style={rowStyle}>
                <span style={{ color: 'var(--text-secondary, #999)' }}>{t('updateCheck.latestVersion')}</span>
                <span>{result.latestVersion ? `v${result.latestVersion}` : '—'}</span>
              </div>
              {result.updateAvailable ? (
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: 8,
                    background: 'rgba(16, 185, 129, 0.1)',
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    color: '#10b981',
                    fontSize: 13,
                  }}
                >
                  {t('updateCheck.available')}
                </div>
              ) : (
                <div
                  style={{
                    padding: '10px 14px',
                    borderRadius: 8,
                    background: 'rgba(16, 185, 129, 0.1)',
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    color: '#10b981',
                    fontSize: 13,
                  }}
                >
                  {t('updateCheck.upToDate')}
                </div>
              )}
              {result.publishedAt && (
                <div style={rowStyle}>
                  <span style={{ color: 'var(--text-secondary, #999)' }}>{t('updateCheck.releasedAt')}</span>
                  <span>
                    {new Intl.DateTimeFormat(language, { dateStyle: 'long' }).format(new Date(result.publishedAt))}
                  </span>
                </div>
              )}
              {result.releaseUrl && (
                <a
                  href={result.releaseUrl}
                  target="_blank"
                  rel="noreferrer"
                  style={{ color: 'var(--accent, #c96f4a)', fontSize: 13 }}
                >
                  {t('updateCheck.openRelease')}
                </a>
              )}
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
