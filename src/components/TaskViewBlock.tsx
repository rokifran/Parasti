// Embedded task view block (T19): reuses TaskBoard (board mode) or
// CalendarView (month mode). Configuration lives in block.props —
// { view: 'board' | 'calendar', labels?: string[] } — content stays empty.
// One shared GET /api/tasks per page via taskViewCache (D4).

import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../api/client';
import { Block, BlockProps, Label, Task } from '../types';
import { getTasksCached, invalidateTasks } from '../utils/taskViewCache';
import { useConfig } from '../contexts/ConfigContext';
import { useLanguage } from '../i18n/LanguageContext';
import { TaskBoard } from './TaskBoard';
import { TimelineView } from './TimelineView';
import { TaskEditModal } from './TaskEditModal';
import { addMonths, CalendarView, toKey } from './CalendarView';
import { ChevronLeftIcon, ChevronRightSmallIcon } from './Icons';

interface Props {
  block: Block;
  onPropsChange?: (id: string, props: BlockProps, options?: { record?: boolean }) => void;
}

export function TaskViewBlock({ block, onPropsChange }: Props) {
  const { t, language } = useLanguage();
  const { hasFeature } = useConfig();

  const rawProps = block.props ?? {};
  const view = rawProps.view === 'calendar' ? 'calendar' : rawProps.view === 'timeline' ? 'timeline' : 'board';
  const labelIds = useMemo(() => (
    Array.isArray(rawProps.labels) ? rawProps.labels.filter((x): x is string => typeof x === 'string') : []
  ), [rawProps.labels]);

  const [tasks, setTasks] = useState<Task[]>([]);
  const [today, setToday] = useState('');
  const [error, setError] = useState(false);
  const [moveError, setMoveError] = useState(false);
  const [labels, setLabels] = useState<Label[]>([]);
  const [editing, setEditing] = useState<Task | null>(null);
  // Local month cursor for calendar mode; never touches the URL (D6).
  const [cursor, setCursor] = useState(() => new Date());

  useEffect(() => {
    let active = true;
    getTasksCached()
      .then(res => {
        if (!active) return;
        setTasks(res.tasks);
        setToday(res.today);
      })
      .catch(err => {
        console.error('Failed to load tasks for block', err);
        if (active) setError(true);
      });
    api.labels.list()
      .then(res => { if (active) setLabels(res.labels); })
      .catch(err => { console.error('Failed to load labels for block', err); });
    return () => { active = false; };
  }, []);

  // A stored label id that no longer exists (label deleted) reads as "all".
  const validLabelIds = useMemo(
    () => labelIds.filter(id => labels.length === 0 || labels.some(l => l.id === id)),
    [labelIds, labels]
  );
  const labelFiltered = useMemo(() => (
    validLabelIds.length
      ? tasks.filter(tk => validLabelIds.some(id => tk.labels?.some(l => l.id === id)))
      : tasks
  ), [tasks, validLabelIds]);
  // Board shows only the month picked with the chevrons below (same month
  // navigation as the calendar tab); the calendar grid is already scoped to
  // the cursor month, so it renders the label filter alone.
  const monthKey = toKey(cursor).slice(0, 7); // "YYYY-MM"
  const filtered = useMemo(
    () => labelFiltered.filter(tk => tk.due_date.slice(0, 7) === monthKey),
    [labelFiltered, monthKey]
  );

  if (!hasFeature('tasks')) {
    return <div className="task-view-placeholder">{t('taskView.disabled')}</div>;
  }

  // Optimistic status change with rollback, same pattern as TasksPage (D5).
  const patchStatus = async (id: string, status: Task['status']) => {
    setMoveError(false);
    const prev = tasks;
    setTasks(ts => ts.map(tk => (tk.id === id ? { ...tk, status } : tk)));
    try {
      await api.tasks.update(id, { status });
      invalidateTasks();
    } catch (err) {
      console.error('Failed to update task', err);
      setTasks(prev);
      setMoveError(true);
    }
  };

  const toggle = (task: Task) => patchStatus(task.id, task.status === 'done' ? 'open' : 'done');
  const move = (id: string, status: Task['status']) => patchStatus(id, status);

  const setMode = (next: 'board' | 'calendar' | 'timeline') => {
    if (next === view) return;
    onPropsChange?.(block.id, { ...rawProps, view: next });
  };

  const setLabelFilter = (value: string) => {
    const next = { ...rawProps };
    if (value) next.labels = [value]; else delete next.labels;
    onPropsChange?.(block.id, next);
  };

  const monthTitle = new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric' }).format(cursor);
  // Same month nav for all three modes; the cursor is local block state and
  // never touches the URL (T19 D6).
  const monthNav = (
    <div className="task-view-toolbar">
      <button type="button" className="task-view-mode-btn" aria-label={t('tasks.prevMonth')} onClick={() => setCursor(c => addMonths(c, -1))}>
        <ChevronLeftIcon size={14} />
      </button>
      <span className="task-view-month-title">{monthTitle}</span>
      <button type="button" className="task-view-mode-btn" aria-label={t('tasks.nextMonth')} onClick={() => setCursor(c => addMonths(c, 1))}>
        <ChevronRightSmallIcon size={14} />
      </button>
    </div>
  );

  return (
    <div className="task-view-block">
      {onPropsChange && (
        <div className="task-view-toolbar">
          <button
            type="button"
            className={`task-view-mode-btn ${view === 'board' ? 'active' : ''}`}
            onClick={() => setMode('board')}
          >
            {t('taskView.modeBoard')}
          </button>
          <button
            type="button"
            className={`task-view-mode-btn ${view === 'calendar' ? 'active' : ''}`}
            onClick={() => setMode('calendar')}
          >
            {t('taskView.modeCalendar')}
          </button>
          <button
            type="button"
            className={`task-view-mode-btn ${view === 'timeline' ? 'active' : ''}`}
            onClick={() => setMode('timeline')}
          >
            {t('taskView.modeTimeline')}
          </button>
          <select
            className="task-view-label-filter"
            value={validLabelIds[0] ?? ''}
            onChange={e => setLabelFilter(e.target.value)}
            aria-label={t('taskView.filterLabel')}
          >
            <option value="">{t('taskView.allLabels')}</option>
            {labels.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </div>
      )}

      {error && <div className="tasks-error" role="alert">{t('tasks.loadError')}</div>}

      {tasks.length === 0 && !error ? (
        <div className="task-view-empty">{t('taskView.empty')}</div>
      ) : view === 'board' ? (
        <>
          {monthNav}
          <div className="task-view-body">
            <TaskBoard tasks={filtered} today={today} moveError={moveError} onToggle={toggle} onOpen={setEditing} onMove={move} />
          </div>
        </>
      ) : view === 'timeline' ? (
        <>
          {monthNav}
          <div className="task-view-body">
            <TimelineView tasks={filtered} cursor={cursor} today={today} onOpen={setEditing} onToggle={toggle} />
          </div>
        </>
      ) : (
        <>
          {monthNav}
          <div className="task-view-body">
            {/* Events stay out (K5): a label-filtered view must not show items the
                filter ignores. */}
            <CalendarView
              view="month"
              cursor={cursor}
              events={[]}
              tasks={labelFiltered}
              now={new Date()}
              onOpenTask={setEditing}
              onToggleTask={toggle}
            />
          </div>
        </>
      )}

      {editing && (
        <TaskEditModal
          task={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            invalidateTasks();
            getTasksCached()
              .then(res => { setTasks(res.tasks); setToday(res.today); })
              .catch(() => {});
          }}
        />
      )}
    </div>
  );
}

