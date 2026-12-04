// Tasks page: four bucket tabs (overdue / today / upcoming / done) over the
// /api/tasks CRUD. "Today" always follows the institution's TIMEZONE, not the
// browser's or the server's clock.

import React, { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { api } from '../api/client';
import type { Task, TaskPriority } from '../types';
import { todayIn, addDays } from '../../server/shared/tasks';
import { useConfig } from '../contexts/ConfigContext';
import { useLanguage } from '../i18n/LanguageContext';
import { ConfirmDialog } from './ConfirmDialog';
import { TaskEditModal } from './TaskEditModal';
import { LabelChip } from './LabelChip';
import { CheckIcon, CheckSquareIcon, LoaderIcon, PlusIcon, TrashIcon } from './Icons';
import { TaskBoard, formatDue } from './TaskBoard';

type Tab = 'overdue' | 'today' | 'upcoming' | 'done';

const TABS: Tab[] = ['overdue', 'today', 'upcoming', 'done'];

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
  const [tab, setTab] = useState<Tab>('today');
  const [params, setParams] = useSearchParams();
  // URL is the source of truth for the view, so back/forward work; anything
  // but ?view=board falls back to the list.
  const view: 'list' | 'board' = params.get('view') === 'board' ? 'board' : 'list';
  const [tasks, setTasks] = useState<Task[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [title, setTitle] = useState('');
  const [moveError, setMoveError] = useState(false);
  const [today, setToday] = useState<string>(() => todayIn(config.timezone));
  const [dueDate, setDueDate] = useState(() => ymdIn(config.timezone));
  const [dueTime, setDueTime] = useState('');
  const [priority, setPriority] = useState<TaskPriority>('normal');
  const [adding, setAdding] = useState(false);

  const [editing, setEditing] = useState<Task | null>(null);
  const [deleting, setDeleting] = useState<Task | null>(null);
  const [removing, setRemoving] = useState(false);

  // Keep the default date correct if config arrives after the first render.
  useEffect(() => {
    setDueDate(ymdIn(config.timezone));
  }, [config.timezone]);

  const reload = useCallback(() => {
    let active = true;
    setLoading(true);
    setError(null);
    const params =
      view === 'board'
        ? { due: 'all' }
        : tab === 'done'
          ? { due: 'all', status: 'done' }
          : { due: tab };
    api.tasks.list(params)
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
  }, [tab, view]);

  useEffect(() => reload(), [reload]);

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
        priority,
      });
      setTitle('');
      setDueTime('');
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
      if (view === 'board') return; // board state is already correct
      reload();
    } catch (err) {
      console.error('Failed to update task', err);
      if (view === 'board') {
        setTasks(prev);
        setMoveError(true);
      } else {
        setError(t('tasks.actionError'));
      }
    }
  };

  const toggle = (task: Task) => patchStatus(task.id, task.status === 'done' ? 'open' : 'done');
  const move = (id: string, status: Task['status']) => patchStatus(id, status);

  const setView = (v: 'list' | 'board') => {
    const next = new URLSearchParams(params);
    if (v === 'board') next.set('view', 'board'); else next.delete('view');
    setParams(next);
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
        </div>
      </header>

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
          tasks={tasks}
          today={today}
          onToggle={toggle}
          onOpen={setEditing}
          onMove={move}
          moveError={moveError}
        />
      ) : tasks.length === 0 ? (
        <div className="tasks-empty">{t('tasks.noTasks')}</div>
      ) : (
        <ul className="tasks-list">
          {tasks.map(task => {
            const isDone = task.status === 'done';
            return (
              <li
                key={task.id}
                className={`tasks-row ${isDone ? 'tasks-row--done' : ''} tasks-row--${task.bucket}${!isDone && task.due_date === tomorrow && task.bucket === 'upcoming' ? ' tasks-row--h1' : ''}`}
              >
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
    </div>
  );
}
