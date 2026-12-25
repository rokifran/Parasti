// Timeline view (T23, Notion database-timeline look; T26 adds multi-day
// spans): a horizontal day ruler for the cursor month with task bars placed
// on their date range. A bar spans start_date → end_date, each falling back
// to due_date — the deadline always lies inside the bar (shared validation
// enforces start ≤ due ≤ end). Bars wider than one day overlap neighbouring
// tasks and cascade into lanes via greedy interval packing; bars are clipped
// at the month edges when a span reaches beyond it. Presentational like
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

// Reading order: by bar start (start_date ?? due_date), all-day first, then
// by time, then by title — also the stacking order inside a day's lanes.
const sortTasks = (a: Task, b: Task) => {
  const aStart = a.start_date ?? a.due_date;
  const bStart = b.start_date ?? b.due_date;
  if (aStart !== bStart) return aStart < bStart ? -1 : 1;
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
  const lastKey = toKey(new Date(year, month, daysInMonth));

  const placed = useMemo(() => {
    const sorted = [...tasks].sort(sortTasks);
    // laneEnds[lane] = last end date that lane is occupied through. A bar is
    // free in any lane whose end lies before this bar's start (string keys
    // compare correctly); same-day tasks cascade down. Callers scope tasks to
    // the cursor month by due_date, so a span can only spill over one side;
    // clip the bar at the month edges.
    const laneEnds: string[] = [];
    return sorted.map(task => {
      const start = task.start_date ?? task.due_date;
      const end = task.end_date ?? task.due_date;
      let lane = laneEnds.findIndex(endKey => endKey < start);
      if (lane === -1) {
        lane = laneEnds.length;
        laneEnds.push(end);
      } else {
        laneEnds[lane] = end;
      }
      const day = start < firstKey ? 0 : Number(start.slice(8, 10)) - 1;
      const last = end > lastKey ? daysInMonth : Number(end.slice(8, 10));
      return { task, lane, day, span: last - day };
    });
  }, [tasks, firstKey, lastKey, daysInMonth]);

  const lanes = Math.max(1, placed.reduce((m, p) => Math.max(m, p.lane + 1), 0));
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
          {placed.map(({ task, lane, day, span }) => {
            const start = task.start_date ?? task.due_date;
            const end = task.end_date ?? task.due_date;
            const range = span > 1 ? `${start} → ${end}` : null;
            const time = task.due_time
              ? `${hm(parseHm(task.due_time) ?? 0)}${task.end_time ? `–${hm(parseHm(task.end_time) ?? 0)}` : ''}`
              : null;
            return (
              <button
                key={task.id}
                type="button"
                className={`timeline-bar ${task.status === 'done' ? 'timeline-bar--done' : ''}`}
                style={{
                  ...chipStyle(blockColor(task.labels)),
                  left: day * DAY_W + 2,
                  top: lane * BAR_STEP + 8,
                  width: span * DAY_W - 4,
                  height: BAR_H,
                }}
                title={[range, time, task.title].filter(Boolean).join(' · ')}
                onClick={() => onOpen?.(task)}
              >
                <span className="timeline-bar-title">{task.title}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
