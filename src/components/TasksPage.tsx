// Tasks page: bucket tabs (all / overdue / today / upcoming / done) over the
// /api/tasks CRUD. "Today" always follows the institution's TIMEZONE, not the
// browser's or the server's clock. List view adds a month filter with the
// same chevron navigation as the board in TaskViewBlock.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { Label, Task, TaskPriority } from '../types';
import { todayIn, addDays } from '../../server/shared/tasks';
import { useConfig } from '../contexts/ConfigContext';
import { useLanguage } from '../i18n/LanguageContext';
import { ConfirmDialog } from './ConfirmDialog';
import { TaskEditModal } from './TaskEditModal';
import { LabelChip } from './LabelChip';
import { CheckIcon, CheckSquareIcon, ChevronLeftIcon, ChevronRightSmallIcon, LoaderIcon, PlusIcon, TrashIcon } from './Icons';
import { TaskBoard, formatDue } from './TaskBoard';
import { addMonths, toKey } from './CalendarView';
import { TimelineView } from './TimelineView';

type Tab = 'all' | 'overdue' | 'today' | 'upcoming' | 'done';

const TABS: Tab[] = ['all', 'overdue', 'today', 'upcoming', 'done'];

const MONTH_RE = /^\d{4}-\d{2}$/;

function ymdIn(timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

export function TasksPage() {
  const { t, language } = useLanguage();
  const { config } = useConfig();
  const tomorrow = addDays(todayIn(config.timezone), 1);
  const [tab, setTab] = useState<Tab>('all');
  const [params, setParams] = useSearchParams();
  // URL is the source of truth for the view, so back/forward work; anything
  // but ?view=board / ?view=timeline falls back to the list. ?month=YYYY-MM
  // (list only, absent = all months) scopes the list the same way the board
  // scopes a month; the timeline always shows one month (absent = today's).
  const viewParam = params.get('view');
  const view: 'list' | 'board' | 'timeline' =
    viewParam === 'board' ? 'board' : viewParam === 'timeline' ? 'timeline' : 'list';
  const monthParam = params.get('month') || '';
  const month = MONTH_RE.test(monthParam) ? monthParam : 'all';
  const labelParam = params.get('label') || '';
  const [tasks, setTasks] = useState<Task[]>([]);
  const [labels, setLabels] = useState<Label[]>([]);
  const [loading, setLoading] = useState(true);
  const [labelsLoaded, setLabelsLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [moveError, setMoveError] = useState(false);
  const [today, setToday] = useState<string>(() => todayIn(config.timezone));
  // The month cursor is derived from ?month= (or today when "all"), so
  // back/forward keeps the chevrons aligned with the list.
  const cursor = MONTH_RE.test(month)
    ? new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 1, 1)
    : new Date(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1, 1);
  const [dueDate, setDueDate] = useState(() => ymdIn(config.timezone));
  const [dueTime, setDueTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('normal');
  const [adding, setAdding] = useState(false);

  const [editing, setEditing] = useState<Task | null>(null);
  const [deleting, setDeleting] = useState<Task | null>(null);
  const [removing, setRemoving] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [confirmBulk, setConfirmBulk] = useState(false);
  const [bulkRemoving, setBulkRemoving] = useState(false);

  useEffect(() => {
    let active = true;
    api.labels.list()
      .then(res => { if (active) setLabels(res.labels); })
      .catch(err => { console.error('Failed to load labels', err); })
      .finally(() => { if (active) setLabelsLoaded(true); });
    return () => { active = false; };
  }, []);

  // A stored label id that no longer exists (label deleted) reads as "all".
  const labelId = labelParam && (!labelsLoaded || labels.some(l => l.id === labelParam)) ? labelParam : '';
  const visibleTasks = useMemo(() => (
    labelId ? tasks.filter(tk => tk.labels?.some(l => l.id === labelId)) : tasks
  ), [tasks, labelId]);

  // Keep the default date correct if config arrives after the first render.
  useEffect(() => {
    setDueDate(ymdIn(config.timezone));
  }, [config.timezone]);

  const reload = useCallback(() => {
    let active = true;
    setLoading(true);
    setError(null);
    // Last calendar day of the cursor month — a hardcoded -31 sends ranges
    // like 2026-02-31 on short months, which the API rejects with 400
    // (isValidYmd), leaving every view empty whenever ?month= is set. Found
    // while smoke-testing the T25 label filter on November.
    const monthLast = String(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate()).padStart(2, '0');
    const monthRange = month === 'all' ? {} : { from: `${month}-01`, to: `${month}-${monthLast}` };
    const q =
      tab === 'done'
        ? { due: 'all', status: 'done', ...monthRange }
        : tab === 'all'
          ? { due: 'all', ...monthRange }
          : { due: tab, ...monthRange };
    api.tasks.list(q)
      .then(res => {
        if (!active) return;
        setTasks(res.tasks);
        setToday(res.today);
      })
      .catch(err => {
        console.error('Failed to load tasks', err);
        if (active) setError(t('tasks.loadError'));
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, view, month]);

  useEffect(() => reload(), [reload]);

  // Filter changes invalidate the selection (both list and board).
  useEffect(() => {
    setSelected(new Set());
  }, [tab, view, month, labelId]);

  const add = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) { setError(t('tasks.titleRequired')); return; }
    setAdding(true);
    setError(null);
    try {
      await api.tasks.create({
        title: title.trim(),
        due_date: dueDate,
        due_time: dueTime || null,
        end_time: dueTime && endTime ? endTime : null,
        priority,
      });
      setTitle('');
      setDueTime('');
      setEndTime('');
      reload();
    } catch (err) {
      console.error('Failed to create task', err);
      setError(t('tasks.actionError'));
    } finally {
      setAdding(false);
    }
  };

  // Shared by the board checkbox, board drag-drop and the list checkbox:
  // optimistic status change, rollback + board error banner on failure.
  const patchStatus = async (id: string, status: Task['status']) => {
    setError(null);
    setMoveError(false);
    const prev = tasks;
    setTasks(ts => ts.map(tk => (tk.id === id ? { ...tk, status } : tk)));
    try {
      await api.tasks.update(id, { status });
      if (view !== 'list') return; // board/timeline state is already correct
      reload();
    } catch (err) {
      console.error('Failed to update task', err);
      if (view !== 'list') {
        setTasks(prev);
        setMoveError(true);
      } else {
        setError(t('tasks.actionError'));
      }
    }
  };

  const toggle = (task: Task) => patchStatus(task.id, task.status === 'done' ? 'open' : 'done');
  const move = (id: string, status: Task['status']) => patchStatus(id, status);

  const setView = (v: 'list' | 'board' | 'timeline') => {
    const next = new URLSearchParams(params);
    if (v === 'list') next.delete('view'); else next.set('view', v);
    setParams(next);
  };

  const setMonth = (value: string) => {
    const next = new URLSearchParams(params);
    if (value === 'all') next.delete('month'); else next.set('month', value);
    setParams(next);
  };
  const setLabel = (value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set('label', value); else next.delete('label');
    setParams(next);
  };
  const stepMonth = (n: number) => {
    const d = addMonths(cursor, n);
    setMonth(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  };

  const toggleSelected = (id: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const removeSelected = async () => {
    if (selected.size === 0) return;
    setBulkRemoving(true);
    try {
      const results = await Promise.allSettled([...selected].map(id => api.tasks.remove(id)));
      if (results.some(r => r.status === 'rejected')) {
        console.error('Failed to delete some tasks', results);
        setError(t('tasks.actionError'));
      }
      setSelected(new Set());
      setConfirmBulk(false);
      reload();
    } finally {
      setBulkRemoving(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setRemoving(true);
    try {
      await api.tasks.remove(deleting.id);
      setDeleting(null);
      reload();
    } catch (err) {
      console.error('Failed to delete task', err);
      setError(t('tasks.actionError'));
      setDeleting(null);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="tasks-page">
      <header className="tasks-header">
        <h1 className="tasks-title"><CheckSquareIcon size={18} /> {t('tasks.title')}</h1>
        <div className="tasks-view-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'list'}
            className={`tasks-tab ${view === 'list' ? 'active' : ''}`}
            onClick={() => setView('list')}
          >
            {t('tasks.viewList')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'board'}
            className={`tasks-tab ${view === 'board' ? 'active' : ''}`}
            onClick={() => setView('board')}
          >
            {t('tasks.viewBoard')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'timeline'}
            className={`tasks-tab ${view === 'timeline' ? 'active' : ''}`}
            onClick={() => setView('timeline')}
          >
            {t('tasks.viewTimeline')}
          </button>
        </div>
      </header>

      <div className="tasks-filters">
        <div className="tasks-tabs" role="tablist">
          {TABS.map(v => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={tab === v}
              className={`tasks-tab ${tab === v ? 'active' : ''}`}
              onClick={() => setTab(v)}
            >
              {t(`tasks.tab.${v}`)}
            </button>
          ))}
        </div>
        <div className="tasks-month-nav" role="group" aria-label={t('tasks.monthFilter')}>
          <button
            type="button"
            className="tasks-tab tasks-month-step"
            onClick={() => stepMonth(-1)}
            aria-label={t('tasks.prevMonth')}
          >
            <ChevronLeftIcon size={14} />
          </button>
          {view !== 'timeline' && (
            <button
              type="button"
              className={`tasks-tab ${month === 'all' ? 'active' : ''}`}
              onClick={() => setMonth('all')}
            >
              {t('tasks.allMonths')}
            </button>
          )}
          <button
            type="button"
            className="tasks-tab tasks-month-step"
            onClick={() => stepMonth(1)}
            aria-label={t('tasks.nextMonth')}
          >
            <ChevronRightSmallIcon size={14} />
          </button>
        </div>
        <select
          className="task-view-label-filter"
          value={labelId}
          onChange={e => setLabel(e.target.value)}
          aria-label={t('tasks.filterLabel')}
        >
          <option value="">{t('tasks.allLabels')}</option>
          {labels.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        {(month !== 'all' || view === 'timeline') && (
          <span className="tasks-month-title">
            {new Intl.DateTimeFormat(language, { month: 'long', year: 'numeric' }).format(cursor)}
          </span>
        )}
      </div>
      {visibleTasks.length > 0 && (
        <div className="tasks-selection-bar">
          {!selectMode ? (
            <button type="button" className="tasks-tab" onClick={() => setSelectMode(true)}>
              {t('tasks.select')}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="tasks-tab"
                onClick={() => setSelected(prev => (
                  prev.size === visibleTasks.length ? new Set() : new Set(visibleTasks.map(tk => tk.id))
                ))}
              >
                {selected.size === visibleTasks.length ? t('tasks.clearSelection') : t('tasks.selectAll')}
              </button>
              <button
                type="button"
                className="tasks-bulk-delete"
                disabled={selected.size === 0}
                onClick={() => setConfirmBulk(true)}
              >
                <TrashIcon size={14} />
                {t('tasks.deleteSelected', { count: selected.size })}
              </button>
              <button
                type="button"
                className="tasks-tab"
                onClick={() => { setSelectMode(false); setSelected(new Set()); }}
              >
                {t('tasks.cancelSelection')}
              </button>
            </>
          )}
        </div>
      )}
      <form className="tasks-form" onSubmit={add}>
        <input
          className="tasks-form-title"
          type="text"
          value={title}
          onChange={e => setTitle(e.target.value)}
          placeholder={t('tasks.titlePlaceholder')}
          maxLength={200}
          aria-label={t('tasks.titleLabel')}
        />
        <input
          type="date"
          value={dueDate}
          onChange={e => setDueDate(e.target.value)}
          aria-label={t('tasks.dueDate')}
          required
        />
        <input
          type="time"
          value={dueTime}
          onChange={e => setDueTime(e.target.value)}
          aria-label={t('tasks.timeOptional')}
        />
        <input
          type="time"
          value={endTime}
          onChange={e => setEndTime(e.target.value)}
          disabled={!dueTime}
          aria-label={t('tasks.endTime')}
        />
        <select
          value={priority}
          onChange={e => setPriority(e.target.value as TaskPriority)}
          aria-label={t('tasks.priority')}
        >
          <option value="high">{t('tasks.priorityHigh')}</option>
          <option value="normal">{t('tasks.priorityNormal')}</option>
          <option value="low">{t('tasks.priorityLow')}</option>
        </select>
        <button type="submit" className="tasks-add-btn" disabled={adding}>
          {adding ? <LoaderIcon size={14} /> : <PlusIcon size={14} />}
          {t('tasks.add')}
        </button>
      </form>

      {error && <div className="tasks-error" role="alert">{error}</div>}

      {loading ? (
        <div className="tasks-empty">…</div>
      ) : view === 'board' ? (
        <TaskBoard
          tasks={visibleTasks}
          today={today}
          onToggle={toggle}
          onOpen={setEditing}
          onMove={move}
          moveError={moveError}
          selectMode={selectMode}
          selected={selected}
          onToggleSelect={toggleSelected}
        />
      ) : view === 'timeline' ? (
        <TimelineView
          tasks={visibleTasks.filter(tk => tk.due_date.slice(0, 7) === toKey(cursor).slice(0, 7))}
          cursor={cursor}
          today={today}
          onOpen={setEditing}
        />
      ) : visibleTasks.length === 0 ? (
        <div className="tasks-empty">{t('tasks.noTasks')}</div>
      ) : (
        <ul className="tasks-list">
          {visibleTasks.map(task => {
            const isDone = task.status === 'done';
            const isSelected = selected.has(task.id);
            return (
              <li
                key={task.id}
                className={`tasks-row ${isDone ? 'tasks-row--done' : ''} tasks-row--${task.bucket}${!isDone && task.due_date === tomorrow && task.bucket === 'upcoming' ? ' tasks-row--h1' : ''}${isSelected ? ' tasks-row--selected' : ''}`}
              >
                {selectMode && (
                  <input
                    type="checkbox"
                    className="tasks-row-select"
                    checked={isSelected}
                    onChange={() => toggleSelected(task.id)}
                    aria-label={t('tasks.selectTask', { title: task.title })}
                  />
                )}
                <button
                  type="button"
                  className={`tasks-check ${isDone ? 'tasks-check--done' : ''}`}
                  role="checkbox"
                  aria-checked={isDone}
                  aria-label={isDone ? t('tasks.markOpen') : t('tasks.markDone')}
                  onClick={() => toggle(task)}
                >
                  {isDone && <CheckIcon size={12} />}
                </button>
                <button
                  type="button"
                  className={`tasks-row-title${task.priority === 'high' ? ' tasks-row-title--high' : ''}${task.priority === 'low' ? ' tasks-row-title--low' : ''}`}
                  onClick={() => setEditing(task)}
                >
                  {task.priority === 'high' && <span className="task-prio-flag" aria-hidden="true">❗</span>}
                  {task.title}
                </button>
                {task.labels?.map(l => (
                  <LabelChip key={l.id} label={l} />
                ))}
                <span className="tasks-row-date">{formatDue(task, language)}</span>
                <button
                  type="button"
                  className="tasks-row-delete"
                  onClick={() => setDeleting(task)}
                  title={t('tasks.deleteTask')}
                  aria-label={t('tasks.deleteTask')}
                >
                  <TrashIcon size={15} />
                </button>
              </li>
            );
          })}
        </ul>
      )}

      {editing && (
        <TaskEditModal
          task={editing}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); reload(); }}
        />
      )}

      <ConfirmDialog
        open={!!deleting}
        title={t('tasks.confirmDeleteTitle', { title: deleting?.title || '' })}
        description={t('tasks.confirmDeleteBody')}
        confirmLabel={t('tasks.deleteTask')}
        confirmTone="danger"
        loading={removing}
        onConfirm={remove}
        onCancel={() => { if (!removing) setDeleting(null); }}
      />
      <ConfirmDialog
        open={confirmBulk}
        title={t('tasks.confirmBulkDeleteTitle', { count: selected.size })}
        description={t('tasks.confirmDeleteBody')}
        confirmLabel={t('tasks.deleteSelected', { count: selected.size })}
        confirmTone="danger"
        loading={bulkRemoving}
        onConfirm={removeSelected}
        onCancel={() => { if (!bulkRemoving) setConfirmBulk(false); }}
      />
    </div>
  );
}
