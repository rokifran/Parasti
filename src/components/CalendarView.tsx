// Reusable calendar views (day / month / year), extracted from CalendarPage.
// Presentational only: the cursor is a controlled prop and the URL stays the
// caller's business, so the same component also serves the embedded task_view
// block (month only, local month stepping, cells inert unless a callback is
// provided). Dates are local wall-clock keys built from Date parts (never
// toISOString, which would shift the day to UTC).

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CalendarEvent, Label, Task } from '../types';
import { LABEL_COLORS } from '../../server/shared/labels';
import { useLanguage } from '../i18n/LanguageContext';
import { CheckSquareIcon } from './Icons';

export type View = 'day' | 'month' | 'year';

const pad = (n: number) => String(n).padStart(2, '0');
export const toKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
// Month/year stepping always lands on day 1 so the cursor stays a valid
// representative of the period (addMonths rolls over long months cleanly).
export const addMonths = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth() + n, 1);

// Monday-first 6-row (42-cell) grid for one month, used by both the big month
// view and the mini months in the year view.
export function monthGrid(year: number, month: number): Date[] {
  const first = new Date(year, month, 1);
  const start = new Date(year, month, 1 - (first.getDay() + 6) % 7);
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

// Day view geometry: each hour is a fixed slice of an absolutely positioned
// 24h canvas; blocks are placed by minutes-since-midnight. GUTTER must match
// the CSS variable --calendar-gutter (time-label column width).
export const HOUR_HEIGHT = 48;
export const GUTTER = 64;

// "HH:MM" (input[type=time]) or "HH:MM:SS" (SQLite) -> minutes since midnight.
export function parseHm(s: string | null | undefined): number | null {
  if (!s) return null;
  const m = /^(\d{1,2}):(\d{2})/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}
export const hm = (min: number) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

// First valid label color as a CSS custom property value; undefined lets the
// stylesheet fall back to the theme accent.
export function blockColor(labels: Label[] | undefined): string | undefined {
  const c = labels?.find(l => l.color)?.color;
  return c && (LABEL_COLORS as readonly string[]).includes(c) ? `var(--label-${c})` : undefined;
}

// Timed entries sorted by start, overlapping runs side by side in columns.
// Greedy: a cluster is a run of entries that all start before the cluster's
// latest end; inside a cluster each entry takes the first free column.
interface TimedEntry<T> { kind: 'event' | 'task'; item: T; start: number; end: number; col: number; cols: number; }
export function layoutTimed<T>(raw: Array<{ kind: 'event' | 'task'; item: T; start: number; end: number }>): TimedEntry<T>[] {
  const sorted = [...raw].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: TimedEntry<T>[] = [];
  let cluster: typeof raw = [];
  let clusterEnd = -1;
  const flush = () => {
    if (!cluster.length) return;
    const colEnds: number[] = [];
    const cols: number[] = [];
    for (const e of cluster) {
      let col = colEnds.findIndex(end => end <= e.start);
      if (col === -1) { col = colEnds.length; colEnds.push(e.end); }
      else colEnds[col] = e.end;
      cols.push(col);
    }
    cluster.forEach((e, i) => out.push({ ...e, col: cols[i], cols: colEnds.length }));
    cluster = [];
    clusterEnd = -1;
  };
  for (const e of sorted) {
    if (cluster.length && e.start >= clusterEnd) flush();
    cluster.push(e);
    clusterEnd = Math.max(clusterEnd, e.end);
  }
  flush();
  return out;
}

export interface CalendarViewProps {
  view: View;
  // Controlled by the caller: the page derives it from the URL, the embedded
  // block from local state.
  cursor: Date;
  events: CalendarEvent[];
  tasks: Task[];
  // Today highlight (cells) and the current-time line (day view).
  now: Date;
  onOpenEvent?: (e: CalendarEvent) => void;
  onOpenTask?: (task: Task) => void;
  onToggleTask?: (task: Task) => void;
  // Empty slot in the day view; absent = slots are not clickable.
  onCreateAt?: (start: string) => void;
  // Clicking a month/mini-month cell; absent = cells render as inert spans.
  onOpenDay?: (d: Date) => void;
  // Clicking a mini-month title in the year view; absent = titles are inert.
  onOpenMonth?: (d: Date) => void;
}

export function CalendarView({
  view,
  cursor,
  events,
  tasks,
  now,
  onOpenEvent,
  onOpenTask,
  onToggleTask,
  onCreateAt,
  onOpenDay,
  onOpenMonth,
}: CalendarViewProps) {
  const { t, language } = useLanguage();

  // date -> events for that date (server already sorts within a date).
  const byDate = useMemo(() => {
    const map = new Map<string, CalendarEvent[]>();
    for (const e of events) {
      const list = map.get(e.event_date);
      if (list) list.push(e); else map.set(e.event_date, [e]);
    }
    return map;
  }, [events]);

  const todayKey = toKey(now);
  const year = cursor.getFullYear();
  const locale = language;
  const weekdayNames = useMemo(() => {
    // 2024-01-01 is a Monday, so +i walks Mon..Sun in order.
    const fmt = new Intl.DateTimeFormat(locale, { weekday: 'short' });
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2024, 0, 1 + i)));
  }, [locale]);
  const dayLabel = (d: Date) => new Intl.DateTimeFormat(locale, { day: 'numeric' }).format(d);

  const dayEvents = byDate.get(toKey(cursor)) ?? [];
  const dayTasks = useMemo(() => tasks.filter(task => task.due_date === toKey(cursor)), [tasks, cursor]);

  return (
    <>
      {view === 'day' && (
        <DayView
          cursor={cursor}
          events={dayEvents}
          tasks={dayTasks}
          now={now}
          onOpenEvent={onOpenEvent}
          onOpenTask={onOpenTask}
          onToggleTask={onToggleTask}
          onCreateAt={onCreateAt}
        />
      )}
      {view === 'month' && (
        <div className="calendar-month">
          <div className="calendar-weekdays">
            {weekdayNames.map(w => <span key={w} className="calendar-weekday">{w}</span>)}
          </div>
          <div className="calendar-grid">
            {monthGrid(year, cursor.getMonth()).map((d, i) => {
              const key = toKey(d);
              const outside = d.getMonth() !== cursor.getMonth();
              const eventCount = byDate.get(key)?.length ?? 0;
              const taskCount = tasks.filter(task => task.due_date === key).length;
              const cellClass = `calendar-cell ${outside ? 'calendar-cell--outside' : ''} ${key === todayKey ? 'calendar-cell--today' : ''}`;
              const cell = (
                <>
                  <span className="calendar-cell-day">{dayLabel(d)}</span>
                  {eventCount > 0 && (
                    <span className="calendar-cell-count" title={t(eventCount === 1 ? 'calendar.eventCount_one' : 'calendar.eventCount_other', { count: eventCount })}>
                      <span className="calendar-event-dot" /> {eventCount}
                    </span>
                  )}
                  {taskCount > 0 && (
                    <span className="calendar-cell-count calendar-cell-count--task" title={t(taskCount === 1 ? 'calendar.taskCount_one' : 'calendar.taskCount_other', { count: taskCount })}>
                      <CheckSquareIcon size={11} /> {taskCount}
                    </span>
                  )}
                </>
              );
              // The page navigates (URL); the embedded block either passes a
              // no-op-free callback or nothing at all (cells stay spans).
              return onOpenDay ? (
                <button key={i} type="button" className={cellClass} onClick={() => onOpenDay(d)}>
                  {cell}
                </button>
              ) : (
                <span key={i} className={cellClass}>{cell}</span>
              );
            })}
          </div>
        </div>
      )}
      {view === 'year' && (
        <div className="calendar-year-grid">
          {Array.from({ length: 12 }, (_, m) => (
            <div key={m} className="calendar-minimonth">
              {onOpenMonth ? (
                <button type="button" className="calendar-minimonth-title" onClick={() => onOpenMonth(new Date(year, m, 1))}>
                  {new Intl.DateTimeFormat(locale, { month: 'long' }).format(new Date(year, m, 1))}
                </button>
              ) : (
                <span className="calendar-minimonth-title">{new Intl.DateTimeFormat(locale, { month: 'long' }).format(new Date(year, m, 1))}</span>
              )}
              <div className="calendar-minimonth-weekdays">
                {weekdayNames.map(w => <span key={w}>{w[0]}</span>)}
              </div>
              <div className="calendar-minimonth-grid">
                {monthGrid(year, m).map((d, i) => {
                  const key = toKey(d);
                  const outside = d.getMonth() !== m;
                  const hasEvents = (byDate.get(key)?.length ?? 0) > 0;
                  return hasEvents && !outside && onOpenDay ? (
                    <button key={i} type="button" className={`calendar-mini-cell calendar-mini-cell--event ${key === todayKey ? 'calendar-cell--today' : ''}`} onClick={() => onOpenDay(d)}>
                      {dayLabel(d)}
                    </button>
                  ) : (
                    <span key={i} className={`calendar-mini-cell ${outside ? 'calendar-cell--outside' : ''} ${key === todayKey ? 'calendar-cell--today' : ''}`}>
                      {dayLabel(d)}
                    </span>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// Day view: Google-Calendar-style single day. Head row (timezone gutter,
// weekday/date, all-day strip) stays put; the 24h grid below scrolls. Timed
// events and tasks are absolutely positioned blocks; empty-slot clicks create
// an event prefilled with date + rounded-down 30-min time.
function DayView({ cursor, events, tasks, now, onOpenEvent, onOpenTask, onToggleTask, onCreateAt }: {
  cursor: Date;
  events: CalendarEvent[];
  tasks: Task[];
  now: Date;
  onOpenEvent?: (e: CalendarEvent) => void;
  onOpenTask?: (task: Task) => void;
  onToggleTask?: (task: Task) => void;
  onCreateAt?: (start: string) => void;
}) {
  const { t, language } = useLanguage();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const hoursRef = useRef<HTMLDivElement | null>(null);

  const isToday = toKey(cursor) === toKey(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();

  // Jump the scroll position once per day switch: to "now" when viewing today,
  // otherwise to the morning. nowMinutes is intentionally not a dependency.
  const dayKey = toKey(cursor);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const target = isToday ? now.getHours() * HOUR_HEIGHT : 8 * HOUR_HEIGHT;
    el.scrollTop = Math.max(0, target - HOUR_HEIGHT);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dayKey]);

  const allDayEvents = events.filter(e => !parseHm(e.start_time));
  const allDayTasks = tasks.filter(task => !parseHm(task.due_time));
  const timed = layoutTimed<CalendarEvent | Task>([
    ...events
      .map(e => ({ kind: 'event' as const, item: e, start: parseHm(e.start_time) }))
      .filter((e): e is typeof e & { start: number } => e.start !== null)
      .map(e => {
        const end = parseHm(e.item.end_time);
        // No end time (or an inverted range) reads as a one-hour event.
        return { ...e, end: end !== null && end > e.start ? end : e.start + 60 };
      }),
    ...tasks
      .map(task => ({ kind: 'task' as const, item: task, start: parseHm(task.due_time) }))
      .filter((task): task is typeof task & { start: number } => task.start !== null)
      // Window end (T24); the fixed 60-minute block is the no-end fallback.
      .map(task => ({ ...task, end: parseHm(task.item.end_time) ?? task.start + 60 })),
  ]);

  const hourFmt = useMemo(() => new Intl.DateTimeFormat(language, { hour: 'numeric' }), [language]);
  const weekdayShort = useMemo(
    () => new Intl.DateTimeFormat(language, { weekday: 'short' }).format(cursor).toUpperCase(),
    [language, cursor]
  );
  const dayNumber = new Intl.DateTimeFormat(language, { day: 'numeric' }).format(cursor);
  const tzOffset = -cursor.getTimezoneOffset() / 60;
  const tzLabel = `${t('calendar.gmt')}${tzOffset >= 0 ? '+' : '−'}${Math.abs(tzOffset % 1) === 0 ? Math.abs(tzOffset) : Math.abs(tzOffset).toFixed(1)}`;

  const onGridClick = (e: React.MouseEvent) => {
    if (!onCreateAt) return;
    const el = hoursRef.current;
    if (!el) return;
    // The content rect moves with the scroll, so clientY - top is already in
    // canvas coordinates.
    const y = e.clientY - el.getBoundingClientRect().top;
    const minutes = Math.min(23 * 60 + 30, Math.max(0, Math.floor((y / HOUR_HEIGHT) * 2) * 30));
    onCreateAt(hm(minutes));
  };

  const chipStyle = (color: string | undefined) =>
    ({ '--block-color': color }) as React.CSSProperties;

  return (
    <div className="calendar-day-view">
      <div className="calendar-day-head">
        <span className="calendar-day-tz">{tzLabel}</span>
        <div className="calendar-day-head-main">
          <div className="calendar-day-title">
            <span className="calendar-day-weekday">{weekdayShort}</span>
            <span className={`calendar-day-number ${isToday ? 'calendar-day-number--today' : ''}`}>{dayNumber}</span>
          </div>
          <div className="calendar-day-allday">
            {allDayEvents.map(e => (
              <button
                key={e.id}
                type="button"
                className="calendar-day-chip"
                style={chipStyle(blockColor(e.labels))}
                onClick={() => onOpenEvent?.(e)}
              >
                {e.title}
              </button>
            ))}
            {allDayTasks.map(task => (
              <span
                key={task.id}
                className={`calendar-day-chip calendar-day-chip--task ${task.status !== 'open' ? 'calendar-day-chip--done' : ''}`}
                style={chipStyle(blockColor(task.labels))}
              >
                <input
                  type="checkbox"
                  checked={task.status === 'done'}
                  onChange={() => onToggleTask?.(task)}
                  aria-label={`${t('calendar.task')}: ${task.title}`}
                />
                <button type="button" className="calendar-day-chip-title" onClick={() => onOpenTask?.(task)}>
                  {task.title}
                </button>
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="calendar-day-scroll" ref={scrollRef}>
        <div
          className="calendar-day-hours"
          ref={hoursRef}
          style={{ height: 24 * HOUR_HEIGHT, '--calendar-gutter': `${GUTTER}px` } as React.CSSProperties}
          onClick={onGridClick}
        >
          {Array.from({ length: 24 }, (_, h) => (
            <div key={h} className="calendar-hour" style={{ top: h * HOUR_HEIGHT }}>
              <span className="calendar-hour-label">{hourFmt.format(new Date(2024, 0, 1, h))}</span>
            </div>
          ))}
          {/* Lane right of the time gutter: block percentages resolve against
              the lane, not the whole grid, so nothing overflows horizontally. */}
          <div className="calendar-day-lane">
            {timed.map(({ kind, item, start, end, col, cols }) => {
              const task = kind === 'task' ? (item as Task) : null;
              const event = kind === 'event' ? (item as CalendarEvent) : null;
              const done = task !== null && task.status !== 'open';
              return (
                <div
                  key={`${kind}-${item.id}`}
                  className={`calendar-day-block ${task ? 'calendar-day-block--task' : ''} ${done ? 'calendar-day-block--done' : ''}`}
                  style={{
                    top: (start / 1440) * 24 * HOUR_HEIGHT,
                    height: Math.max(((end - start) / 1440) * 24 * HOUR_HEIGHT, 20),
                    left: `${col * 100 / cols}%`,
                    width: `calc(${100 / cols}% - 4px)`,
                    ...chipStyle(blockColor((task ?? event)?.labels)),
                  } as React.CSSProperties}
                  role="button"
                  tabIndex={0}
                  onClick={e => { e.stopPropagation(); task ? onOpenTask?.(task) : event && onOpenEvent?.(event); }}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.stopPropagation();
                      task ? onOpenTask?.(task) : event && onOpenEvent?.(event);
                    }
                  }}
                >
                  {task && (
                    <input
                      type="checkbox"
                      className="calendar-day-block-check"
                      checked={task.status === 'done'}
                      onChange={() => onToggleTask?.(task)}
                      onClick={e => e.stopPropagation()}
                      aria-label={`${t('calendar.task')}: ${task.title}`}
                    />
                  )}
                  <span className="calendar-day-block-title">{item.title}</span>
                  {/* A task has a due time, not a range: show only its start. */}
                  <span className="calendar-day-block-time">
                    {task ? hm(start) : `${hm(start)} – ${hm(end)}`}
                  </span>
                </div>
              );
            })}
            {isToday && (
              <div className="calendar-now-line" style={{ top: (nowMinutes / 1440) * 24 * HOUR_HEIGHT }}>
                <span className="calendar-now-dot" />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
