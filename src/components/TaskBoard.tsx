// Kanban board (T12): three status columns (open / done / cancelled) with
// HTML5-native drag and drop, same pattern as the block handle in Block.tsx.
// Presentational only — task state and API calls live in TasksPage.

import React, { useMemo, useState } from 'react';
import type { Task } from '../types';
import { addDays } from '../../server/shared/tasks';
import { useLanguage } from '../i18n/LanguageContext';
import { LabelChip } from './LabelChip';
import { CheckIcon } from './Icons';

const COLUMNS: Array<{ status: Task['status']; labelKey: string }> = [
  { status: 'open', labelKey: 'tasks.statusOpen' },
  { status: 'done', labelKey: 'tasks.statusDone' },
  { status: 'cancelled', labelKey: 'tasks.statusCancelled' },
];

const PRIO_RANK: Record<Task['priority'], number> = {
  high: 0,
  normal: 1,
  low: 2,
};

interface Props {
  tasks: Task[];
  today: string;
  onToggle: (task: Task) => void;
  onOpen: (task: Task) => void;
  onMove: (id: string, status: Task['status']) => void;
  moveError: boolean;
  selectMode?: boolean;
  selected?: Set<string>;
  onToggleSelect?: (id: string) => void;
}

// Shared with the list view so both render due dates the same way.
export function formatDue(task: Task, language: string): string {
  const d = new Date(`${task.due_date}T00:00:00Z`);
  const date = isNaN(d.getTime())
    ? task.due_date
    : new Intl.DateTimeFormat(language, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(d);
  return task.due_time
    ? `${date} · ${task.due_time}${task.end_time ? `–${task.end_time}` : ''}`
    : date;
}

export function TaskBoard({ tasks, today, onToggle, onOpen, onMove, moveError, selectMode = false, selected, onToggleSelect }: Props) {
  const { t, language } = useLanguage();
  const [dragId, setDragId] = useState<string | null>(null);
  const [overStatus, setOverStatus] = useState<Task['status'] | null>(null);
  const tomorrow = addDays(today, 1);

  const columns = useMemo(() => {
    const groups = new Map<Task['status'], Task[]>();
    for (const { status } of COLUMNS) groups.set(status, []);
    for (const task of tasks) groups.get(task.status)?.push(task);
    for (const group of groups.values()) {
      group.sort((a, b) =>
        PRIO_RANK[a.priority] - PRIO_RANK[b.priority] ||
        a.due_date.localeCompare(b.due_date) ||
        (a.due_time ?? '9999').localeCompare(b.due_time ?? '9999') ||
        a.id.localeCompare(b.id)
      );
    }
    return COLUMNS.map(({ status, labelKey }) => ({
      status,
      labelKey,
      cards: groups.get(status)!,
    }));
  }, [tasks]);

  return (
    <div>
      {moveError && <div className="tasks-error" role="alert">{t('tasks.moveFailed')}</div>}
      <div className="tasks-board">
        {columns.map(({ status, labelKey, cards }) => (
          <div
            key={status}
            className={`tasks-column${overStatus === status && dragId ? ' tasks-column--drop' : ''}`}
            onDragOver={e => { e.preventDefault(); setOverStatus(status); }}
            onDragLeave={() => setOverStatus(prev => (prev === status ? null : prev))}
            onDrop={e => {
              e.preventDefault();
              const id = dragId || e.dataTransfer.getData('text/plain');
              const task = tasks.find(tk => tk.id === id);
              if (task && task.status !== status) onMove(id, status);
              setDragId(null);
              setOverStatus(null);
            }}
          >
            <div className="tasks-column-head">
              <span>{t(labelKey)}</span>
              <span className="tasks-column-count">{cards.length}</span>
            </div>
            <div className="tasks-cards">
              {cards.length === 0
                ? <span className="tasks-empty">{t('tasks.dropHere')}</span>
                : cards.map(task => {
                    const isDone = task.status === 'done';
                      const isSelected = selected?.has(task.id) ?? false;
                      return (
                        <div
                          key={task.id}
                          className={`task-card${isDone ? ' task-card--done' : ''}${isSelected ? ' task-card--selected' : ''}`}
                          draggable={!selectMode}
                          role="button"
                          tabIndex={0}
                          onDragStart={e => {
                            if (selectMode) { e.preventDefault(); return; }
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', task.id);
                            setDragId(task.id);
                          }}
                          onDragEnd={() => { setDragId(null); setOverStatus(null); }}
                          onClick={() => { if (selectMode) onToggleSelect?.(task.id); else onOpen(task); }}
                          onKeyDown={e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              if (selectMode) onToggleSelect?.(task.id); else onOpen(task);
                            }
                          }}
                        >
                          {selectMode && (
                            <input
                              type="checkbox"
                              className="tasks-row-select"
                              checked={isSelected}
                              onClick={e => e.stopPropagation()}
                              onChange={() => onToggleSelect?.(task.id)}
                              aria-label={t('tasks.selectTask', { title: task.title })}
                            />
                          )}
                        <button
                          type="button"
                          className={`tasks-check${isDone ? ' tasks-check--done' : ''}`}
                          role="checkbox"
                          aria-checked={isDone}
                          aria-label={isDone ? t('tasks.markOpen') : t('tasks.markDone')}
                          onClick={e => { e.stopPropagation(); onToggle(task); }}
                        >
                          {isDone && <CheckIcon size={12} />}
                        </button>
                        <div className="task-card-body">
                          <span className={`task-card-title${task.priority === 'high' ? ' task-card-title--high' : ''}${task.priority === 'low' ? ' task-card-title--low' : ''}`}>
                            {task.priority === 'high' && <span className="task-prio-flag" aria-hidden="true">❗</span>}
                            {task.title}
                          </span>
                          {task.labels && task.labels.length > 0 && (
                            <div className="task-card-labels">
                              {task.labels.map(l => <LabelChip key={l.id} label={l} />)}
                            </div>
                          )}
                          <span className={`task-card-date${task.due_date < today ? ' task-card-date--danger' : task.due_date === tomorrow ? ' task-card-date--warning' : ''}`}>
                            {formatDue(task, language)}
                          </span>
                        </div>
                      </div>
                    );
                  })}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
