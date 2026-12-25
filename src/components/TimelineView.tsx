// Timeline view (T23): Notion-style month timeline over tasks — date-grouped
// agenda rows. Presentational like TaskBoard: the caller owns the data fetch,
// the month cursor (URL on the page, local state in the task_view block) and
// the edit modal. Bars carry the first label's color via --block-color, same
// contract CalendarView chips use. Dates are local wall-clock keys built from
// Date parts (never toISOString, which would shift the day to UTC).

import React, { useMemo } from 'react';
import type { Task } from '../types';
import { useLanguage } from '../i18n/LanguageContext';
import { blockColor, hm, parseHm, toKey } from './CalendarView';

interface Props {
  tasks: Task[]; // already scoped to the cursor month + label filter
  cursor: Date;
  today: string;
  onOpen?: (task: Task) => void;
  onToggle?: (task: Task) => void;
}

// All-day (no due_time) first, then by time, then by title.
const sortTasks = (a: Task, b: Task) => {
  if (a.due_time !== b.due_time) {
    if (!a.due_time) return -1;
    if (!b.due_time) return 1;
    return a.due_time < b.due_time ? -1 : 1;
  }
  return a.title.localeCompare(b.title);
};

export function TimelineView({ tasks, cursor, today, onOpen, onToggle }: Props) {
  const { t, language } = useLanguage();

  const groups = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const task of [...tasks].sort(sortTasks)) {
      const list = map.get(task.due_date);
      if (list) list.push(task);
      else map.set(task.due_date, [task]);
    }
    return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  }, [tasks]);

  if (groups.length === 0) {
    return <div className="timeline-empty">{t('tasks.noTasks')}</div>;
  }

  const dayFmt = new Intl.DateTimeFormat(language, { weekday: 'short', day: 'numeric' });
  const chipStyle = (color: string | undefined) =>
    ({ '--block-color': color }) as React.CSSProperties;

  return (
    <div className="timeline-view">
      {groups.map(([date, list]) => (
        <div key={date} className="timeline-group">
          <span className={`timeline-group-date ${date === today ? 'timeline-group-date--today' : ''}`}>
            {dayFmt.format(new Date(Number(date.slice(0, 4)), Number(date.slice(5, 7)) - 1, Number(date.slice(8, 10))))}
          </span>
          <div className="timeline-chips">
            {list.map(task => (
              <span
                key={task.id}
                className={`timeline-chip ${task.status === 'done' ? 'timeline-chip--done' : ''}`}
                style={chipStyle(blockColor(task.labels))}
              >
                {onToggle && (
                  <input
                    type="checkbox"
                    checked={task.status === 'done'}
                    onChange={() => onToggle(task)}
                    aria-label={`${t('calendar.task')}: ${task.title}`}
                  />
                )}
                <button type="button" className="timeline-chip-title" onClick={() => onOpen?.(task)}>
                  {task.title}
                </button>
                {task.due_time && (
                  <span className="timeline-chip-time">
                    {task.end_time
                      ? `${hm(parseHm(task.due_time) ?? 0)}–${hm(parseHm(task.end_time) ?? 0)}`
                      : hm(parseHm(task.due_time) ?? 0)}
                  </span>
                )}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
