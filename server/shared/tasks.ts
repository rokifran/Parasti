// Shared task rules. Both backends (server/index.ts and
// functions/api/[[route]].ts) call these so validation, "today" and the list
// buckets stay identical.

export const TASK_STATUSES = ['open', 'done', 'cancelled'] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TASK_PRIORITIES = ['high', 'normal', 'low'] as const;

export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export interface TaskInput {
  title?: string;
  due_date?: string;
  start_date?: string | null;
  end_date?: string | null;
  due_time?: string | null;
  end_time?: string | null;
  status?: TaskStatus;
  priority?: TaskPriority;
  page_id?: string | null;
}

export type TaskValidation = { error: string } | { value: TaskInput };

export type TaskBucket = 'overdue' | 'today' | 'upcoming' | 'done' | 'cancelled';

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const HM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

// A real calendar date: the regex only checks the shape, so 2026-02-30 would
// otherwise slip through. Round-tripping through UTC catches that.
export function isValidYmd(s: string): boolean {
  if (!YMD_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function isValidHm(s: string): boolean {
  return HM_RE.test(s);
}

// The institution's "today", independent of the server's own timezone
// (Cloudflare runs in UTC). `en-CA` yields YYYY-MM-DD.
export function todayIn(timeZone: string, now: number = Date.now()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(now));
}

// Pure calendar arithmetic in UTC, so no local-time DST can shift the result.
export function addDays(ymd: string, n: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + n));
  const yy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

// Validates the body of POST /tasks (partial = false) and PATCH /tasks/:id
// (partial = true). Fields absent from the body are absent from `value`, which
// is what makes PATCH partial. On PATCH the backends pass the existing row so
// the end_time window and the date span can reconcile with what is stored.
export function validateTaskInput(
  body: unknown,
  partial: boolean,
  existing?: {
    due_date?: string | null;
    start_date?: string | null;
    end_date?: string | null;
    due_time?: string | null;
    end_time?: string | null;
  } | null
): TaskValidation {
  const b = (body || {}) as Record<string, unknown>;
  const value: TaskInput = {};

  if (!partial || b.title !== undefined) {
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (!title) return { error: 'Title is required' };
    if (title.length > 200) return { error: 'Title is too long' };
    value.title = title;
  }

  if (!partial || b.due_date !== undefined) {
    const dueDate = typeof b.due_date === 'string' ? b.due_date : '';
    if (!isValidYmd(dueDate)) return { error: 'Invalid due date' };
    // The deadline must stay inside the stored span (T26): a due_date moved
    // past the stored start or end would invert the bar; reject and let the
    // caller widen the span together with the move.
    if (partial) {
      const start = b.start_date !== undefined ? b.start_date : existing?.start_date ?? null;
      const end = b.end_date !== undefined ? b.end_date : existing?.end_date ?? null;
      if (typeof start === 'string' && start && dueDate < start) return { error: 'Start date is after due date' };
      if (typeof end === 'string' && end && dueDate > end) return { error: 'End date is before due date' };
    }
    value.due_date = dueDate;
  }

  // Date span (T26): optional frame around the deadline for multi-day
  // timeline bars. Empty/null clears (the bar collapses to due_date); absent =
  // untouched on PATCH. Each side is checked against the effective due date —
  // from this request or, on PATCH, from the row being edited — so the
  // deadline always lies inside the span.
  if (!partial || b.start_date !== undefined) {
    if (b.start_date == null || b.start_date === '') {
      value.start_date = null;
    } else if (typeof b.start_date === 'string' && isValidYmd(b.start_date)) {
      const due = b.due_date !== undefined ? b.due_date : existing?.due_date ?? null;
      if (due && b.start_date > due) return { error: 'Start date is after due date' };
      // A start moved past the stored end inverts the span; reject and let
      // the caller adjust both sides together.
      if (b.end_date === undefined && existing?.end_date && existing.end_date < b.start_date) {
        return { error: 'Start date is after end date' };
      }
      value.start_date = b.start_date;
    } else {
      return { error: 'Invalid start date' };
    }
  }
  if (!partial || b.end_date !== undefined) {
    if (b.end_date == null || b.end_date === '') {
      value.end_date = null;
    } else if (typeof b.end_date === 'string' && isValidYmd(b.end_date)) {
      const due = b.due_date !== undefined ? b.due_date : existing?.due_date ?? null;
      if (due && b.end_date < due) return { error: 'End date is before due date' };
      const start = b.start_date !== undefined ? b.start_date : existing?.start_date ?? null;
      if (typeof start === 'string' && start && b.end_date < start) {
        return { error: 'End date is before start date' };
      }
      value.end_date = b.end_date;
    } else {
      return { error: 'Invalid end date' };
    }
  }

  // An explicit empty/null value clears the time; an absent key leaves it
  // untouched on PATCH. On create, absent means all-day (null).
  if (!partial || b.due_time !== undefined) {
    if (b.due_time == null || b.due_time === '') {
      value.due_time = null;
      // The window dies with its start (unless the request sets a new end).
      if (b.end_time === undefined) value.end_time = null;
    } else if (typeof b.due_time === 'string' && isValidHm(b.due_time)) {
      value.due_time = b.due_time;
      // A start moved past the stored end inverts the window; reject and let
      // the caller adjust both fields together.
      if (b.end_time === undefined && existing?.end_time && existing.end_time < b.due_time) {
        return { error: 'End time is before start time' };
      }
    } else {
      return { error: 'Invalid due time' };
    }
  }

  // Window end (T24): strings of HH:MM compare correctly as text. The start of
  // the window is due_time — from this request or, on PATCH, from the row
  // being edited. Empty/null clears; absent = untouched.
  if (!partial || b.end_time !== undefined) {
    if (b.end_time == null || b.end_time === '') {
      value.end_time = null;
    } else if (typeof b.end_time === 'string' && isValidHm(b.end_time)) {
      const due = b.due_time !== undefined ? b.due_time : existing?.due_time ?? null;
      if (!due) return { error: 'End time requires a due time' };
      if (b.end_time < due) return { error: 'End time is before start time' };
      value.end_time = b.end_time;
    } else {
      return { error: 'Invalid end time' };
    }
  }

  if (b.status !== undefined) {
    if (typeof b.status !== 'string' || !(TASK_STATUSES as readonly string[]).includes(b.status)) {
      return { error: 'Invalid status' };
    }
    value.status = b.status as TaskStatus;
  }

  if (b.priority !== undefined) {
    if (
      typeof b.priority !== 'string' ||
      !(TASK_PRIORITIES as readonly string[]).includes(b.priority)
    ) {
      return { error: 'Invalid priority' };
    }
    value.priority = b.priority as TaskPriority;
  }

  if (!partial || b.page_id !== undefined) {
    if (b.page_id == null || b.page_id === '') {
      value.page_id = null;
    } else if (typeof b.page_id === 'string') {
      value.page_id = b.page_id;
    } else {
      return { error: 'Invalid page' };
    }
  }

  return { value };
}

export function taskBucket(
  task: { due_date: string; status: string },
  today: string
): TaskBucket {
  if (task.status === 'done') return 'done';
  if (task.status === 'cancelled') return 'cancelled';
  if (task.due_date < today) return 'overdue';
  if (task.due_date === today) return 'today';
  return 'upcoming';
}
