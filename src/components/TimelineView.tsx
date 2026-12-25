// Timeline view (T23, reworked to the Notion database-timeline look): a
// horizontal day ruler for the cursor month with task bars placed on their
// date. Bars are one day wide — Parasti tasks are single-day (T24's time
// window is within-day) — so horizontal overlap only happens between tasks on
// the same date, which stack into lanes (greedy packing). Presentational like
// TaskBoard: the caller owns the data fetch, the month cursor (URL on the
// page, local state in the task_view block) and the edit modal. Bars carry
// the first label's color via --block-color, the same contract CalendarView
// chips use. Dates are local wall-clock keys built from Date parts (never
// toISOString, which would shift the day to UTC).

import React, { useEffect, useMemo, useRef } from 'react';
import type { Task } from '../types';
import { useLanguage } from '../i18n/LanguageContext';
import { blockColor, hm, parseHm, toKey } from './CalendarView';

interface Props {
  tasks: Task[]; // already scoped to the cursor month + label filter
  cursor: Date;
  today: string;
  onOpen?: (task: Task) => void;
}

const DAY_W = 56; // px per day column; the month scrolls horizontally
const BAR_H = 30; // px bar height
const BAR_STEP = 34; // px per lane, includes the gap

// All-day (no due_time) first, then by time, then by title — also the stacking
// order inside a day's lanes.
const sortTasks = (a: Task, b: Task) => {
  if (a.due_time !== b.due_time) {
    if (!a.due_time) return -1;
    if (!b.due_time) return 1;
    return a.due_time < b.due_time ? -1 : 1;
  }
  return a.title.localeCompare(b.title);
};

export function TimelineView({ tasks, cursor, today, onOpen }: Props) {
  const { t, language } = useLanguage();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const year = cursor.getFullYear();
  const month = cursor.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstKey = toKey(new Date(year, month, 1));

  const placed = useMemo(() => {
    const sorted = [...tasks].sort(sortTasks);
    // laneEnds[lane] = last date key that lane is occupied through. Bars are
    // one day wide, so two tasks overlap iff they share a date; lane 0 stays
    // free for the next date and same-date tasks cascade down. Callers scope
    // tasks to the cursor month, so the day index is the date number.
    const laneEnds: string[] = [];
    return sorted.map(task => {
      let lane = laneEnds.findIndex(end => end < task.due_date);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(task.due_date);
      } else {
        laneEnds[lane] = task.due_date;
      }
      return { task, lane, day: Number(task.due_date.slice(8, 10)) - 1 };
    });
  }, [tasks]);

  const lanes = Math.max(1, placed.reduce((m, p) => Math.max(m, p.lane + 1), 0));
  const lastKey = toKey(new Date(year, month, daysInMonth));
  const todayDay = today >= firstKey && today <= lastKey ? Number(today.slice(8, 10)) - 1 : null;

  // Center the ruler on today when it is in this month, else show the start.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollLeft = todayDay !== null
      ? Math.max(0, todayDay * DAY_W + DAY_W / 2 - el.clientWidth / 2)
      : 0;
  }, [todayDay, year, month]);

  if (placed.length === 0) {
    return <div className="timeline-empty">{t('tasks.noTasks')}</div>;
  }

  const dayFmt = new Intl.DateTimeFormat(language, { weekday: 'narrow' });
  const chipStyle = (color: string | undefined) =>
    ({ '--block-color': color }) as React.CSSProperties;

  return (
    <div className="timeline-view" ref={scrollRef}>
      <div className="timeline-canvas" style={{ width: daysInMonth * DAY_W }}>
        <div className="timeline-head">
          {Array.from({ length: daysInMonth }, (_, i) => {
            const d = new Date(year, month, i + 1);
            const isToday = todayDay === i;
            const isWeekend = d.getDay() === 0 || d.getDay() === 6;
            return (
              <span
                key={i}
                className={`timeline-dayhead ${isToday ? 'timeline-dayhead--today' : ''} ${isWeekend ? 'timeline-dayhead--weekend' : ''}`}
                style={{ left: i * DAY_W, width: DAY_W }}
              >
                <span className="timeline-dayhead-dow">{dayFmt.format(d)}</span>
                <span className="timeline-dayhead-num">{i + 1}</span>
              </span>
            );
          })}
        </div>
        <div className="timeline-body" style={{ height: lanes * BAR_STEP + 16 }}>
          {Array.from({ length: daysInMonth }, (_, i) => {
            const d = new Date(year, month, i + 1);
            const isWeekend = d.getDay() === 0 || d.getDay() === 6;
            return (
              <span
                key={i}
                className={`timeline-daycol ${isWeekend ? 'timeline-daycol--weekend' : ''}`}
                style={{ left: i * DAY_W, width: DAY_W }}
              />
            );
          })}
          {todayDay !== null && (
            <span className="timeline-today-line" style={{ left: todayDay * DAY_W + DAY_W / 2 }} />
          )}
          {placed.map(({ task, lane, day }) => (
            <button
              key={task.id}
              type="button"
              className={`timeline-bar ${task.status === 'done' ? 'timeline-bar--done' : ''}`}
              style={{
                ...chipStyle(blockColor(task.labels)),
                left: day * DAY_W + 2,
                top: lane * BAR_STEP + 8,
                width: DAY_W - 4,
                height: BAR_H,
              }}
              title={task.due_time
                ? `${hm(parseHm(task.due_time) ?? 0)}${task.end_time ? `–${hm(parseHm(task.end_time) ?? 0)}` : ''} · ${task.title}`
                : task.title}
              onClick={() => onOpen?.(task)}
            >
              <span className="timeline-bar-title">{task.title}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
