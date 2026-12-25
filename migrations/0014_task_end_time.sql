-- T24: window jam selesai opsional untuk task. Mulai window = due_time yang
-- sudah ada; kolom ini hanya ujungnya (HH:MM, nullable, dalam satu hari
-- due_date). Tanpa due_time, task tetap all-day.
ALTER TABLE tasks ADD COLUMN end_time TEXT;
