// Calendar page: day, month and year views backed by the /api/events CRUD.
// One fetch per visible year serves all three views. The rendering lives in
// CalendarView; this wrapper owns the URL state (?view=&date=), the fetch and
// the modals.

import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { createPortal } from 'react-dom';
import { api } from '../api/client';
import { CalendarEvent, Label, Task } from '../types';
import { useLanguage } from '../i18n/LanguageContext';
import { ConfirmDialog } from './ConfirmDialog';
import { LabelPickerModal } from './LabelPickerModal';
import { LabelChip } from './LabelChip';
import { TaskEditModal } from './TaskEditModal';
import { CalendarIcon, ChevronLeftIcon, ChevronRightSmallIcon, PlusIcon, XIcon } from './Icons';
import { addDays, addMonths, toKey, CalendarView, View } from './CalendarView';

// View and cursor live in the URL (?view=day&date=YYYY-MM-DD) so the browser's
// back/forward buttons move between calendar states the same way they do
// between pages. Invalid or missing params fall back to month view / today.
const VIEWS: View[] = ['day', 'month', 'year'];
function parseView(v: string | null): View {
  return VIEWS.includes(v as View) ? (v as View) : 'month';
}
function parseDate(s: string | null): Date {
  if (s && /^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split('-').map(Number);
    const dt = new Date(y, m - 1, d);
    if (!isNaN(dt.getTime()) && toKey(dt) === s) return dt;
  }
  return new Date();
}

export function CalendarPage() {
  const { t, language } = useLanguage();
  // URL is the source of truth for view + date, so back/forward work.
  const [params, setParams] = useSearchParams();
  const view = parseView(params.get('view'));
  const cursor = parseDate(params.get('date'));
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // null = closed; { event: null } = create on `date`, else edit that event.
  // `start` prefills the time field when creating from an empty grid slot.
  const [modal, setModal] = useState<{ date: string; start?: string; event: CalendarEvent | null } | null>(null);
  const [taskModal, setTaskModal] = useState<Task | null>(null);
  // `now` is state so the current-time line moves and the day view rolls over
  // at midnight without a manual refresh.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // `replace` for in-place adjustments (prev/next/today), push for view
  // changes and date picks, so back undoes the "navigation" steps first.
  const setUrl = useCallback((nextView: View, nextDate: Date, replace = false) => {
    setParams({ view: nextView, date: toKey(nextDate) }, { replace });
  }, [setParams]);

  const year = cursor.getFullYear();
  const reload = useCallback(() => {
    let active = true;
    setLoading(true);
    setError(null);
    const from = `${year}-01-01`;
    const to = `${year}-12-31`;
    // Task failures must not blank the events the user is looking at.
    Promise.all([
      api.events.list(from, to),
      api.tasks.list({ from, to }).catch(err => {
        console.error('Failed to load tasks', err);
        return { tasks: [] as Task[] };
      }),
    ])
      .then(([evRes, taskRes]) => {
        if (!active) return;
        setEvents(evRes.events);
        setTasks(taskRes.tasks);
      })
      .catch(err => {
        console.error('Failed to load events', err);
        if (active) setError(t('calendar.loadError'));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [year]);

  useEffect(() => reload(), [reload]);

  const step = (dir: number) => {
    if (view === 'day') setUrl(view, addDays(cursor, dir), true);
    else if (view === 'month') setUrl(view, addMonths(cursor, dir), true);
    else setUrl(view, addMonths(cursor, dir * 12), true);
  };

  const openDay = (d: Date) => setUrl('day', d);
  const openMonth = (d: Date) => setUrl('month', new Date(d.getFullYear(), d.getMonth(), 1));

  const locale = language;
  const headerTitle = view === 'day'
    ? new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(cursor)
    : view === 'month'
      ? new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric' }).format(cursor)
      : String(year);

  const toggleTask = useCallback(async (task: Task) => {
    try {
      await api.tasks.update(task.id, { status: task.status === 'done' ? 'open' : 'done' });
      reload();
    } catch (err) {
      console.error('Failed to update task', err);
    }
  }, [reload]);

  return (
    <div className="calendar-page">
      <header className="calendar-header">
        <h1 className="calendar-title"><CalendarIcon size={18} /> {t('calendar.title')}</h1>
        <div className="calendar-nav">
          <button type="button" className="calendar-nav-btn" onClick={() => step(-1)} aria-label="Previous">
            <ChevronLeftIcon size={16} />
          </button>
          <button type="button" className="calendar-nav-btn calendar-nav-btn--today" onClick={() => setUrl(view, new Date(), true)}>
            {t('calendar.today')}
          </button>
          <button type="button" className="calendar-nav-btn" onClick={() => step(1)} aria-label="Next">
            <ChevronRightSmallIcon size={16} />
          </button>
          <span className="calendar-header-title">{headerTitle}</span>
        </div>
        <div className="calendar-actions">
          <div className="calendar-view-switch" role="tablist">
            {(['day', 'month', 'year'] as View[]).map(v => (
              <button
                key={v}
                type="button"
                role="tab"
                aria-selected={view === v}
                className={`calendar-view-btn ${view === v ? 'active' : ''}`}
                onClick={() => setUrl(v, cursor)}
              >
                {t(`calendar.view${v[0].toUpperCase()}${v.slice(1)}` as const)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="calendar-add-btn"
            onClick={() => setModal({ date: toKey(cursor), event: null })}
          >
            <PlusIcon size={14} /> {t('calendar.newEvent')}
          </button>
        </div>
      </header>

      {error && <div className="calendar-error" role="alert">{error}</div>}

      {loading ? (
        <div className="calendar-empty">…</div>
      ) : (
        <CalendarView
          view={view}
          cursor={cursor}
          events={events}
          tasks={tasks}
          now={now}
          onOpenEvent={e => setModal({ date: e.event_date, event: e })}
          onOpenTask={setTaskModal}
          onToggleTask={toggleTask}
          onCreateAt={start => setModal({ date: toKey(cursor), start, event: null })}
          onOpenDay={openDay}
          onOpenMonth={openMonth}
        />
      )}

      {modal && (
        <EventModal
          initialDate={modal.date}
          initialStart={modal.start}
          event={modal.event}
          onClose={() => setModal(null)}
          onSaved={() => { setModal(null); reload(); }}
        />
      )}

      {taskModal && (
        <TaskEditModal
          task={taskModal}
          onClose={() => setTaskModal(null)}
          onSaved={() => { setTaskModal(null); reload(); }}
        />
      )}
    </div>
  );
}

// Create/edit modal, shared by every view. `event` null = create; `initialStart`
// prefills the time field when creating from a clicked grid slot.
function EventModal({ initialDate, initialStart, event, onClose, onSaved }: {
  initialDate: string;
  initialStart?: string;
  event: CalendarEvent | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLanguage();
  const [title, setTitle] = useState(event?.title ?? '');
  const [date, setDate] = useState(event?.event_date ?? initialDate);
  const [start, setStart] = useState(event?.start_time ?? initialStart ?? '');
  const [end, setEnd] = useState(event?.end_time ?? '');
  const [labelIds, setLabelIds] = useState<string[]>(event?.labels?.map(l => l.id) ?? []);
  const [pickedLabels, setPickedLabels] = useState<Label[]>(event?.labels ?? []);
  const [labelPickerOpen, setLabelPickerOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isNew = !event;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !confirmDelete) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [confirmDelete, onClose]);

  const save = async () => {
    if (!title.trim()) { setError(t('calendar.titleRequired')); return; }
    if (start && end && end < start) { setError(t('calendar.actionError')); return; }
    setSaving(true);
    setError(null);
    try {
      const payload = { title: title.trim(), event_date: date, start_time: start || null, end_time: end || null, label_ids: labelIds };
      if (isNew) await api.events.create(payload);
      else await api.events.update(event.id, payload);
      onSaved();
    } catch (err) {
      console.error('Failed to save event', err);
      setError(t('calendar.actionError'));
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!event) return;
    setSaving(true);
    try {
      await api.events.remove(event.id);
      onSaved();
    } catch (err) {
      console.error('Failed to delete event', err);
      setError(t('calendar.actionError'));
      setSaving(false);
      setConfirmDelete(false);
    }
  };

  return createPortal(
    <>
      <div className="event-modal-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget && !confirmDelete) onClose(); }}>
        <div className="event-modal" role="dialog" aria-modal="true" aria-label={isNew ? t('calendar.newEvent') : t('calendar.editEvent')}>
          <div className="event-modal-header">
            <span className="event-modal-title">
              <CalendarIcon size={15} /> {isNew ? t('calendar.newEvent') : t('calendar.editEvent')}
            </span>
            <button type="button" className="event-modal-close" onClick={onClose} aria-label="Close">
              <XIcon size={15} />
            </button>
          </div>

          <div className="event-modal-body">
            <label className="event-modal-field">
              <span>{t('calendar.eventTitle')}</span>
              <input
                autoFocus
                type="text"
                value={title}
                onChange={e => setTitle(e.target.value)}
                placeholder={t('calendar.eventTitlePlaceholder')}
                maxLength={500}
              />
            </label>
            <label className="event-modal-field">
              <span>{t('calendar.date')}</span>
              <input type="date" value={date} onChange={e => setDate(e.target.value)} required />
            </label>
            <div className="event-modal-times">
              <label className="event-modal-field">
                <span>{t('calendar.startTime')}</span>
                <input type="time" value={start} onChange={e => setStart(e.target.value)} />
              </label>
              <label className="event-modal-field">
                <span>{t('calendar.endTime')}</span>
                <input type="time" value={end} onChange={e => setEnd(e.target.value)} />
              </label>
            </div>
            {!start && <div className="event-modal-hint">{t('calendar.allDay')}</div>}
            <div className="event-modal-labels">
              {pickedLabels.map(l => (
                <LabelChip key={l.id} label={l} />
              ))}
              <button type="button" className="label-chip label-chip--add" onClick={() => setLabelPickerOpen(true)}>
                {t('labels.editLabels')}
              </button>
            </div>
            {error && <div className="event-modal-error" role="alert">{error}</div>}
          </div>

          <div className="event-modal-footer">
            {!isNew && (
              <button type="button" className="event-modal-delete" onClick={() => setConfirmDelete(true)}>
                {t('calendar.deleteEvent')}
              </button>
            )}
            <button type="button" className="event-modal-cancel" onClick={onClose}>{t('dialog.cancel')}</button>
            <button type="button" className="event-modal-save" onClick={save} disabled={saving}>
              {t('common.save')}
            </button>
          </div>
        </div>
      </div>

      <LabelPickerModal
        open={labelPickerOpen}
        onClose={() => setLabelPickerOpen(false)}
        selected={labelIds}
        onApply={(ids, labels) => { setLabelIds(ids); setPickedLabels(labels); }}
      />

      <ConfirmDialog
        open={confirmDelete}
        title={t('calendar.confirmDeleteTitle', { title: event?.title || t('calendar.eventTitlePlaceholder') })}
        description={t('calendar.confirmDeleteBody')}
        confirmLabel={t('calendar.deleteEvent')}
        confirmTone="danger"
        loading={saving}
        onConfirm={remove}
        onCancel={() => { if (!saving) setConfirmDelete(false); }}
      />
    </>,
    document.body
  );
}
