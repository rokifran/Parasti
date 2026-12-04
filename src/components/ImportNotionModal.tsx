import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api/client';
import { Page, Block } from '../types';
import { XIcon, UploadIcon, NotebookIcon, DocumentIcon, CheckIcon } from './Icons';
import { useLanguage } from '../i18n/LanguageContext';
import {
  buildNotionTree,
  imageFileIndex,
  localImageRefs,
  mdLinkTargets,
  rewriteImageHref,
  resolveRelativePath,
  NotionNode,
  NotionStats,
} from '../utils/notionImport';

interface Props {
  open: boolean;
  onClose: () => void;
  onImported?: () => void;
}

type Step = 'pick' | 'preview' | 'importing' | 'done';

interface Failure {
  title: string;
  reason: string;
}

interface Summary {
  created: number;
  uploaded: number;
  relinked: number;
  failed: number;
  ignored: number;
}

// Blocks whose content is not inline markdown (see Block.tsx NOT_TEXT_BLOCKS).
const NOT_TEXT_BLOCK_TYPES = new Set(['image', 'file', 'subpage', 'table', 'math', 'bookmark', 'embed', 'column_list', 'columns']);

const pause = () => new Promise<void>((r) => setTimeout(r, 50));

export function ImportNotionModal({ open, onClose, onImported }: Props) {
  const { t } = useLanguage();

  const [step, setStep] = useState<Step>('pick');
  const [stats, setStats] = useState<NotionStats | null>(null);
  const [projects, setProjects] = useState<Page[]>([]);
  const [targetId, setTargetId] = useState<'root' | string>('root');
  const [progress, setProgress] = useState<{ current: number; total: number; failures: Failure[] }>({ current: 0, total: 0, failures: [] });
  const [summary, setSummary] = useState<Summary | null>(null);
  const [importError, setImportError] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const treeRef = useRef<NotionNode[]>([]);
  const filesRef = useRef<File[]>([]);
  const cancelledRef = useRef(false);
  const stepRef = useRef<Step>('pick');
  stepRef.current = step;

  useEffect(() => {
    if (!open) {
      const id = window.setTimeout(() => {
        if (stepRef.current !== 'importing') {
          setStep('pick');
          setStats(null);
          setTargetId('root');
          setProgress({ current: 0, total: 0, failures: [] });
          setSummary(null);
          setImportError(null);
          if (fileInputRef.current) fileInputRef.current.value = '';
        }
      }, 120);
      return () => window.clearTimeout(id);
    }
    // Load projects once per open for the target picker (D9: root + projects).
    api.pages
      .list()
      .then((res) => setProjects((res.pages || []).filter((p) => p.is_project)))
      .catch(() => setProjects([]));
    return undefined;
  }, [open]);

  // Escape closes (unless we're mid-import).
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && stepRef.current !== 'importing') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const busy = step === 'importing';

  const onFolderChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => {
      const picked = Array.from(e.target.files ?? []);
      e.target.value = '';
      if (picked.length === 0) return;
      const { roots, stats: s } = buildNotionTree(picked);
      if (s.pageCount === 0) {
        setImportError(t('importNotion.errorNoMd'));
        return;
      }
      setImportError(null);
      treeRef.current = roots;
      filesRef.current = picked;
      setStats(s);
      setStep('preview');
    },
    [t]
  );

  const runImport = useCallback(async () => {
    const roots = treeRef.current;
    if (roots.length === 0 || busy) return;
    cancelledRef.current = false;
    setImportError(null);
    setSummary(null);
    setProgress({ current: 0, total: 0, failures: [] });
    setStep('importing');

    const failures: Failure[] = [];
    const imgIndex = imageFileIndex(filesRef.current);
    const uploadCache = new Map<File, string>();
    const parentId = targetId === 'root' ? null : targetId;
    const total = countNodes(roots);
    let current = 0;
    let uploaded = 0;

    // uuid -> created page id + first-block snapshot, filled during pass 1.
    const createdPages = new Map<string, { pageId: string; title: string; blocks: Block[] }>();

    const noteFailure = (title: string, reason: string) => {
      failures.push({ title, reason });
      setProgress({ current, total, failures: [...failures] });
    };

    const uploadImages = async (node: NotionNode, markdown: string): Promise<string> => {
      let out = markdown;
      for (const rawHref of localImageRefs(markdown)) {
        let path: string;
        try {
          path = resolveRelativePath(node.dirKey, decodeURIComponent(rawHref));
        } catch {
          continue;
        }
        const fileName = path.split('/').pop() as string;
        const dirKey = path.slice(0, path.length - fileName.length - 1);
        // Notion places a page's assets next to the subfolder (sibling of the
        // .md), so an exact-relative miss falls back to a basename search.
        let file = imgIndex.get(dirKey)?.get(fileName);
        if (!file) {
          for (const bucket of imgIndex.values()) {
            const hit = bucket.get(fileName);
            if (hit) {
              file = hit;
              break;
            }
          }
        }
        if (!file) continue;
        try {
          let fileId = uploadCache.get(file);
          if (!fileId) {
            const res = await api.files.upload(file);
            fileId = res.file.id;
            uploadCache.set(file, fileId);
          }
          out = rewriteImageHref(out, rawHref, fileId);
          uploaded++;
        } catch (err) {
          console.error('Image upload failed:', err);
          noteFailure(file.name, t('importNotion.uploadFailed'));
        }
        await pause();
      }
      return out;
    };

    // Pass 1 — DFS, sequential.
    let parentFailed: string | null = null;
    const dfs = async (nodes: NotionNode[], parentPageId: string | null): Promise<void> => {
      for (const node of nodes) {
        if (cancelledRef.current) return;
        if (parentFailed) {
          noteFailure(node.title, 'parent failed');
          continue;
        }
        let markdown = '';
        if (node.file) {
          try {
            markdown = await node.file.text();
          } catch {
            noteFailure(node.title, t('importNotion.errorReadFile'));
            continue;
          }
        }
        try {
          markdown = await uploadImages(node, markdown);
          current++;
          setProgress({ current, total, failures: [...failures] });
          const res = await api.pages.import({
            markdown,
            title: node.title,
            parent_id: parentPageId ?? parentId,
          });
          await pause();
          if (node.uuid) {
            createdPages.set(node.uuid, { pageId: res.page.id, title: node.title, blocks: res.page.blocks ?? [] });
          }
          childOrder.push({ page: res.page, kids: node.children });
          await dfs(node.children, res.page.id);
          parentFailed = null;
        } catch (err) {
          noteFailure(node.title, err instanceof Error && err.message ? err.message : t('importNotion.errorGeneric'));
        }
      }
    };
    const childOrder: { page: { id: string }; kids: NotionNode[] }[] = [];
    await dfs(roots, null);
    if (cancelledRef.current) {
      setSummary({ created: createdPages.size, uploaded, relinked: 0, failed: failures.length, ignored: stats?.ignoredCount ?? 0 });
      setStep('done');
      return;
    }

    // Alphabetical positions (D5), per created parent — best effort.
    for (const { page, kids } of childOrder) {
      const sorted = [...kids].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
      for (let idx = 0; idx < sorted.length; idx++) {
        const made = createdPages.get(sorted[idx].uuid ?? '\u0000');
        if (!made) continue;
        try {
          await api.pages.update(made.pageId, { position: idx * 1000 });
        } catch (err) {
          console.error('Position update failed:', err);
        }
        await pause();
      }
      void page;
    }

    // Pass 2 — relink inter-page .md links.
    let relinked = 0;
    const relinkFailures: Failure[] = [];
    for (const [, info] of createdPages) {
      for (const block of info.blocks) {
        if (NOT_TEXT_BLOCK_TYPES.has(block.type) || !block.content || !block.content.includes('.md')) continue;
        const targets = mdLinkTargets(block.content);
        if (targets.length === 0) continue;
        let content = block.content;
        for (const rawHref of targets) {
          let decoded: string;
          try {
            decoded = decodeURIComponent(rawHref);
          } catch {
            decoded = rawHref;
          }
          const base = decoded.split('/').pop() as string;
          const uuid = nodeUuidFromName(base);
          const target = uuid ? createdPages.get(uuid) : undefined;
          const full = new RegExp(`\\[[^\\]]*\\]\\(${escapeRe(rawHref)}\\)`, 'g');
          if (target) {
            const title = (target.title || 'Untitled').replace(/[[\]\n]/g, ' ').trim();
            content = content.replace(full, `[${title}](/page/${target.pageId})`);
            relinked++;
          } else {
            content = content.replace(full, '$1');
          }
        }
        if (content !== block.content) {
          try {
            await api.blocks.update(block.id, { content });
            await pause();
          } catch (err) {
            relinkFailures.push({ title: info.title, reason: err instanceof Error && err.message ? err.message : t('importNotion.errorGeneric') });
          }
        }
      }
    }
    failures.push(...relinkFailures);
    setSummary({ created: createdPages.size, uploaded, relinked, failed: failures.length, ignored: stats?.ignoredCount ?? 0 });
    setStep('done');
  }, [busy, targetId, stats, t]);

  const close = useCallback(() => {
    if (busy) return;
    onImported?.();
    onClose();
  }, [busy, onImported, onClose]);

  if (!open) return null;

  return createPortal(
    <div className="import-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) close(); }}>
      <div className="import-modal" role="dialog" aria-modal="true" aria-labelledby="notion-import-title">
        <header className="import-modal-header">
          <div className="import-modal-title-wrap">
            <NotebookIcon size={18} />
            <h2 id="notion-import-title" className="import-modal-title">{t('importNotion.title')}</h2>
          </div>
          <button
            type="button"
            className="import-modal-close-btn"
            onClick={close}
            aria-label={t('importNotion.close')}
            disabled={busy}
          >
            <XIcon size={16} />
          </button>
        </header>

        {step === 'pick' && (
          <>
            <ol className="notion-import-howto">
              {t('importNotion.howTo').split('. ').filter(Boolean).map((line, i) => (
                <li key={i}>{line.replace(/\.$/, '')}</li>
              ))}
            </ol>
            <button type="button" className="import-btn import-btn--primary notion-import-pick" onClick={() => fileInputRef.current?.click()}>
              <UploadIcon size={14} />
              <span>{t('importNotion.pickFolder')}</span>
            </button>
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              onChange={onFolderChange}
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
            />

            <div className="import-parent-question">{t('importNotion.targetProject')}</div>
            <div className="import-parent-options">
              <label className={`import-parent-option ${targetId === 'root' ? 'import-parent-option--selected' : ''}`}>
                <input type="radio" name="notion-target" checked={targetId === 'root'} onChange={() => setTargetId('root')} />
                <span className="import-parent-radio" aria-hidden="true" />
                <span className="import-parent-option-title">{t('importNotion.root')}</span>
              </label>
              <div className="import-parent-tree">
                {projects.map((p) => (
                  <label key={p.id} className={`import-parent-row ${targetId === p.id ? 'import-parent-row--selected' : ''}`}>
                    <input type="radio" name="notion-target" checked={targetId === p.id} onChange={() => setTargetId(p.id)} className="import-parent-row-input" />
                    <span className="import-parent-row-icon" aria-hidden="true">
                      {p.icon ? <span className="import-parent-row-emoji">{p.icon}</span> : <DocumentIcon size={14} />}
                    </span>
                    <span className="import-parent-row-title">{p.title}</span>
                    {targetId === p.id && (
                      <span className="import-parent-row-check" aria-hidden="true"><CheckIcon size={12} /></span>
                    )}
                  </label>
                ))}
              </div>
            </div>
          </>
        )}

        {step === 'preview' && stats && (
          <div className="notion-import-preview">
            <div className="import-parent-question">{t('importNotion.summary')}</div>
            <div className="notion-import-stats">
              <span className="notion-import-chip"><strong>{stats.pageCount}</strong> {t('importNotion.pages')}</span>
              <span className="notion-import-chip"><strong>{stats.maxDepth}</strong> {t('importNotion.depth')}</span>
              <span className="notion-import-chip"><strong>{stats.imageCount}</strong> {t('importNotion.images')}</span>
              <span className="notion-import-chip"><strong>{stats.ignoredCount}</strong> {t('importNotion.ignored')}</span>
            </div>
          </div>
        )}

        {step === 'importing' && (
          <div className="notion-import-running">
            <div className="notion-import-progress-text">{t('importNotion.progress', { n: progress.current, total: progress.total })}</div>
            <div className="notion-import-progress">
              <div className="notion-import-progress-inner" style={{ width: `${progress.total ? (progress.current / progress.total) * 100 : 0}%` }} />
            </div>
          </div>
        )}

        {step === 'done' && summary && (
          <div className="notion-import-done">
            <div className="import-parent-question">{t('importNotion.done')}</div>
            <div className="notion-import-stats">
              <span className="notion-import-chip">{t('importNotion.created', { n: summary.created })}</span>
              <span className="notion-import-chip">{t('importNotion.uploaded', { n: summary.uploaded })}</span>
              <span className="notion-import-chip">{t('importNotion.relinked', { n: summary.relinked })}</span>
              <span className="notion-import-chip">{t('importNotion.ignored')}</span>
            </div>
            {summary.failed > 0 && (
              <div className="notion-import-failures">
                <div className="notion-import-failures-title">{t('importNotion.failed')} ({summary.failed})</div>
                <ul>
                  {progress.failures.map((f, i) => (
                    <li key={i}><strong>{f.title}</strong> — {f.reason}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {importError && <div className="import-error" role="alert">{importError}</div>}

        <footer className="import-modal-footer">
          {step !== 'done' && step !== 'importing' && (
            <button type="button" className="import-btn import-btn--cancel" onClick={close}>
              {t('importNotion.cancel')}
            </button>
          )}
          {step === 'preview' && (
            <button type="button" className="import-btn import-btn--primary" onClick={runImport}>
              <UploadIcon size={14} />
              <span>{t('importNotion.start')}</span>
            </button>
          )}
          {step === 'importing' && (
            <button type="button" className="import-btn import-btn--cancel" onClick={() => { cancelledRef.current = true; }}>
              {t('importNotion.cancel')}
            </button>
          )}
          {step === 'done' && (
            <button type="button" className="import-btn import-btn--primary" onClick={close}>
              {t('importNotion.close')}
            </button>
          )}
        </footer>
      </div>
    </div>,
    document.body
  );
}

// --- helpers used above (kept out of the component body) --------------------

function countNodes(nodes: NotionNode[]): number {
  let n = 0;
  for (const node of nodes) n += 1 + countNodes(node.children);
  return n;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// "B <uuid>" / "B <dashed-uuid>" / "B" -> the uuid the tree recorded, if any.
// The tree keys createdPages by the uuid from the FILE name; link targets
// reference the same file name, so extracting the uuid with the same helper
// logic is what we mirror here via buildNotionTree-independent extraction.
function nodeUuidFromName(name: string): string | null {
  const bare = name.match(/[0-9a-f]{32}/i);
  if (bare) return bare[0].toLowerCase();
  const dashed = name.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return dashed ? dashed[0].toLowerCase() : null;
}
