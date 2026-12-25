-- T26: rentang tanggal untuk bar timeline lintas hari. due_date tetap
-- tenggat/anchor; start_date dan end_date opsional membingkainya
-- (invariant: start_date <= due_date <= end_date). NULL = ikut due_date.
ALTER TABLE tasks ADD COLUMN start_date TEXT;
ALTER TABLE tasks ADD COLUMN end_date TEXT;
