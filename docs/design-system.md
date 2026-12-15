# Parasti — Design System

Dokumen ini adalah aturan pemakaian. Nilai sebenarnya ada di
`src/styles/tokens.css`; jika ada konflik, `tokens.css` yang menang, lalu
perbarui dokumen ini.

Dokumen ini mencerminkan keadaan repo per **16 Des 2026** (rilis v1.10.0).

---

## 1. Prinsip

- **Tenang dan hangat.** Krem kertas dan arang, bukan putih dan abu-abu dingin.
  Aplikasi ini untuk menulis, jadi permukaannya harus terasa seperti kertas.
- **Satu aksen.** Terakota adalah satu-satunya warna aksen. Merah khusus
  bahaya, amber khusus peringatan/tenggat. Warna lain hanya untuk **label**
  pengguna (§2.5).
- **Token saja.** Komponen CSS memakai nama token dari `tokens.css`. Hindari
  hex atau `rgba()` mentah di CSS komponen; fallback inline style di TSX
  (`var(--bg-hover, rgba(...))`) masih ada di beberapa modal lama.
- **Kompatibel dengan Markflare.** Nama token lama dipertahankan agar selektor
  tidak perlu diganti.

---

## 2. Warna

### 2.1 Palet inti

| Peran | Hex | Token | Catatan |
|---|---|---|---|
| Arang (brand) | `#2B2A26` | `--brand-charcoal` | Teks utama terang, latar mark |
| Krem (brand) | `#F4EFE6` | `--brand-cream` | Latar sidebar terang, teks utama gelap |
| Terakota (brand) | `#C05A3C` | `--brand-terracotta` | Aksen non-teks: garis mark, ikon, indikator |
| Hairline ghost | `#C0A88E` | `--brand-ghost` | Dekoratif saja, huruf "a" hantu di logo |

Token brand (`--brand-*`) konstan lintas tema, dipakai untuk logo — bukan untuk
teks UI.

### 2.2 Tema terang (default)

| Token | Nilai | Dipakai untuk |
|---|---|---|
| `--bg-primary` | `#FBF8F2` | Area konten |
| `--bg-secondary` | `#F4EFE6` | Sidebar, panel |
| `--bg-tertiary` | `#EAE3D6` | Blok kode, file, callout |
| `--bg-hover` | `#E6DED0` | Hover |
| `--bg-active` | `#DDD4C4` | Item aktif |
| `--bg-code` | `#F4EFE6` | Latar blok kode |
| `--bg-input` | `#FFFFFF` | Input |
| `--bg-elevated` | `#FFFFFF` | Kartu/task card, panel terangkat |
| `--text-primary` | `#2B2A26` | Judul, isi |
| `--text-secondary` | `#5C5A52` | Metadata, label |
| `--text-tertiary` | `#77726A` | Placeholder, hint |
| `--border-color` | `#E2DACB` | Semua border |
| `--accent` | `#C05A3C` | Ikon, indikator drop, focus |
| `--accent-text` | `#A34A2C` | Link, teks aksen |
| `--accent-hover` | `#A34A2C` | Hover aksen |
| `--accent-soft` | `rgba(192, 90, 60, 0.12)` | Latar aksen lembut |
| `--link-color` | `#A34A2C` | Link |
| `--btn-primary-bg` | `#A34A2C` | Latar tombol utama |
| `--btn-primary-bg-hover` | `#8C3E25` | Hover tombol utama |
| `--btn-primary-text` | `#F4EFE6` | Teks tombol utama |
| `--danger` | `#B23A32` | Error, aksi hapus |
| `--danger-soft` | `rgba(178, 58, 50, 0.1)` | Latar error/hapus |
| `--warning` | `#8A6A1B` | Tenggat hari ini, peringatan non-error |
| `--focus-ring` | `rgba(192, 90, 60, 0.45)` | Ring focus |
| `--selection-bg` | `rgba(192, 90, 60, 0.22)` | Seleksi teks |
| `--ghost` | `#C0A88E` | Dekoratif logo saja |
| `--shadow-sm` | `0 1px 2px rgba(43, 42, 38, 0.06)` | Elemen mengambang tipis |
| `--shadow-md` | `0 4px 16px rgba(43, 42, 38, 0.08)` | Popover |
| `--shadow-lg` | `0 20px 45px rgba(43, 42, 38, 0.10), 0 1px 3px rgba(43, 42, 38, 0.06)` | Dialog |
| `--overlay-scrim` | `rgba(43, 42, 38, 0.45)` | Scrim dialog |

Token tambahan: `--icon-color` (`#2B2A26`), `--icon-color-muted`,
`--sidebar-active-pill`, `--placeholder-border`, `--placeholder-bg`,
`--hover-tint`.

### 2.3 Tema gelap

Aktif bila `<html data-theme="dark">`.

| Token | Nilai | Dipakai untuk |
|---|---|---|
| `--bg-primary` | `#1E1D1A` | Area konten |
| `--bg-secondary` | `#262521` | Sidebar, panel |
| `--bg-tertiary` | `#2F2E29` | Blok kode, file, callout |
| `--bg-hover` | `#37362F` | Hover |
| `--bg-active` | `#3A3932` | Item aktif |
| `--bg-code` | `#171613` | Latar blok kode |
| `--bg-input` | `#171613` | Input |
| `--bg-elevated` | `#262521` | Kartu/task card |
| `--text-primary` | `#F4EFE6` | Judul, isi |
| `--text-secondary` | `#B5AFA3` | Metadata |
| `--text-tertiary` | `#8F897D` | Placeholder |
| `--border-color` | `#3A3832` | Border |
| `--accent` | `#E08A6C` | Ikon, indikator, focus |
| `--accent-text` | `#E08A6C` | Teks aksen |
| `--accent-hover` | `#EA9B7E` | Hover aksen |
| `--accent-soft` | `rgba(224, 138, 108, 0.14)` | Latar aksen lembut |
| `--link-color` | `#E08A6C` | Link |
| `--btn-primary-bg` | `#E08A6C` | Latar tombol utama |
| `--btn-primary-bg-hover` | `#EA9B7E` | Hover tombol utama |
| `--btn-primary-text` | `#1E1D1A` | Teks tombol utama |
| `--danger` | `#E8786F` | Error |
| `--danger-soft` | `rgba(232, 120, 111, 0.12)` | Latar error/hapus |
| `--warning` | `#D9A93E` | Tenggat hari ini |
| `--focus-ring` | `rgba(224, 138, 108, 0.5)` | Ring focus |
| `--selection-bg` | `rgba(224, 138, 108, 0.28)` | Seleksi teks |
| `--ghost` | `#6B6457` | Dekoratif logo |
| `--shadow-sm` | `0 1px 2px rgba(0, 0, 0, 0.3)` | Bayangan tipis |
| `--shadow-md` | `0 4px 16px rgba(0, 0, 0, 0.35)` | Popover |
| `--shadow-lg` | `0 20px 50px rgba(0, 0, 0, 0.4), 0 1px 2px rgba(0, 0, 0, 0.25)` | Dialog |
| `--overlay-scrim` | `rgba(0, 0, 0, 0.55)` | Scrim |

Gelap memakai arang hangat (`#1E1D1A`), bukan abu-abu netral. Mode gelap tetap
terasa seperti versi malam dari kertas yang sama.

### 2.4 Kontras (WCAG 2.1)

Syarat: teks normal ≥ 4,5:1, teks besar dan elemen UI ≥ 3:1. Diukur dengan
rumus luminance relatif WCAG.

| Pasangan | Rasio | Lulus untuk |
|---|---|---|
| Terang: text-primary di bg-primary | 13,55 | Teks normal |
| Terang: text-secondary di bg-primary | 6,52 | Teks normal |
| Terang: text-tertiary di bg-primary | 4,50 | Teks normal (batas) |
| Terang: accent-text di bg-primary | 5,54 | Teks link, normal |
| Terang: accent di bg-primary | 4,15 | Hanya teks besar dan UI non-teks |
| Terang: btn-primary-text di btn-primary-bg | 5,13 | Teks tombol utama |
| Terang: danger di bg-primary | 5,59 | Teks error |
| Terang: warning di bg-primary | 4,76 | Teks peringatan |
| Terang: text-primary di bg-secondary | 12,54 | Teks normal |
| Terang: text-secondary di bg-secondary | 6,03 | Teks normal |
| Terang: text-tertiary di bg-secondary | 4,17 | **Tidak** untuk teks normal di panel |
| Terang: accent di bg-secondary | 3,84 | UI non-teks |
| Terang: danger di bg-secondary | 5,17 | Teks error |
| Terang: warning di bg-secondary | 4,41 | Teks besar/semibold saja |
| Gelap: text-primary di bg-primary | 14,72 | Teks normal |
| Gelap: text-secondary di bg-primary | 7,73 | Teks normal |
| Gelap: text-tertiary di bg-primary | 4,85 | Teks normal |
| Gelap: accent di bg-primary | 6,44 | Teks link, normal |
| Gelap: btn-primary-text di btn-primary-bg | 6,44 | Teks tombol utama |
| Gelap: danger di bg-primary | 5,90 | Teks error |
| Gelap: warning di bg-primary | 7,78 | Teks peringatan |
| Gelap: text-primary di bg-secondary | 13,39 | Teks normal |
| Gelap: text-secondary di bg-secondary | 7,03 | Teks normal |
| Gelap: text-tertiary di bg-secondary | 4,41 | Teks besar/semibold saja |
| Gelap: accent di bg-secondary | 5,86 | Teks link, normal |
| Gelap: danger di bg-secondary | 5,37 | Teks error |
| Gelap: warning di bg-secondary | 7,08 | Teks peringatan |

**Aturan dari angka di atas:**

- `--accent` (`#C05A3C`, 4,15) tidak boleh untuk teks biasa di tema terang.
  Pakai `--accent-text`.
- `--accent` aman untuk ikon, garis, focus ring, dan indikator drop (≥ 3:1).
- `--text-tertiary` di `--bg-secondary` (panel/sidebar) turun di bawah 4,5:1
  pada kedua tema (4,17 terang, 4,41 gelap) — pakai `--text-secondary` untuk
  teks yang harus terbaca di panel.
- Jangan pakai `--ghost` untuk teks atau ikon yang harus terbaca; hanya
  dekorasi.
- Tema gelap `--warning` 7,78 (melewati 4,5); tema terang `--warning` 4,76 di
  bg-primary, tapi 4,41 di bg-secondary.

### 2.5 Warna label pengguna

Warna label opsional per label. Nilai teks/border chip memakai
`--label-<nama>`; latar chip terpilih di picker memakai `--label-<nama>-soft`
(rgba ~14–16%). Amber (`--warning`) dan merah error (`--danger`) sengaja tidak
ada di palet label agar makna semantik tidak bentrok.

| Nama | Terang | Gelap | Kontras terang (bg-primary / bg-secondary) | Kontras gelap (bg-primary / bg-secondary) |
|---|---|---|---|---|
| terracotta | `#A34A2C` | `#E08A6C` | 5,54 / 5,13 | 6,44 / 5,86 |
| biru | `#2F5D7C` | `#8FB7D1` | 6,65 / 6,16 | 7,92 / 7,20 |
| olive | `#55632F` | `#A9B877` | 6,17 / 5,71 | 7,87 / 7,17 |
| plum | `#7A3B5C` | `#D48FAE` | 7,60 / 7,03 | 6,69 / 6,09 |
| teal | `#2E6B62` | `#7FBFB2` | 5,83 / 5,40 | 8,02 / 7,30 |
| cokelat | `#7A4A21` | `#C89A6B` | 7,00 / 6,48 | 6,65 / 6,06 |

Semua warna label lulus ≥ 4,5:1 di kedua permukaan dan kedua tema.

---

## 3. Tipografi

### 3.1 Keluarga font

| Token | Font | Dipakai untuk |
|---|---|---|
| `--font-display` | `'Comfortaa', ui-rounded, system-ui, sans-serif` | Judul/heading display |
| `--font-sans` | System UI stack | Isi, label, menu, tombol, input |
| `--font-mono` | System mono stack | Blok kode, inline code |

Comfortaa di-bundle lokal di `public/fonts/` (`Comfortaa_Regular.ttf`,
`Comfortaa_SemiBold.ttf`, `Comfortaa_Bold.ttf`) dan didaftarkan di
`src/styles/fonts.css` via `@font-face` dengan `font-display: swap`. Jangan
bergantung pada font yang terpasang di sistem.

Catatan implementasi: token `--font-display` didefinisikan di `tokens.css`,
tetapi saat ini pemakaian di `src/index.css`/`src/styles/*.css` masih terbatas
(body memakai `--font-sans`; beberapa heading memakai `--font-sans`/warisan).
Logo memakai path SVG, bukan font. Perilaku saat ini: judul umumnya sans,
bukan Comfortaa.

### 3.2 Skala

| Token | Ukuran | Pemakaian |
|---|---|---|
| `--fs-xs` | 12px | Keterangan, timestamp, chip |
| `--fs-sm` | 13px | Label, sidebar, breadcrumb, tombol |
| `--fs-base` | 14px | Isi default |
| `--fs-md` | 16px | Isi di halaman publik |
| `--fs-lg` | 20px | Heading 3 / judul halaman Tasks |
| `--fs-xl` | 24px | Heading 2 |
| `--fs-2xl` | 30px | Heading 1 |
| `--fs-3xl` | 40px | Judul display |

Bobot: `--fw-regular` (400) untuk isi, `--fw-medium` (500) untuk label,
`--fw-semibold` (600) untuk heading kecil, `--fw-bold` (700) untuk judul.
Line height: `--lh-tight` (1.2), `--lh-snug` (1.3), `--lh-normal` (1.5).

---

## 4. Spasi, radius, dan bayangan

- **Spasi:** kelipatan 4px; `--space-1`..`--space-8` (4, 8, 12, 16, 24, 32,
  48, 64).
- **Radius:** `--radius-sm` (4px) untuk item kecil dan tombol toolbar,
  `--radius-md` (6px) untuk field/kartu kecil, `--radius-lg` (8px) untuk kartu
  panel/board kolom, `--radius-xl` (16px) untuk kartu login, `--radius-full`
  (9999px) untuk chip label, avatar, dan dot. (Beberapa modal lama masih
  memakai nilai mentah 10–12px di CSS.)
- **Bayangan:** `--shadow-sm` untuk elemen mengambang tipis, `--shadow-md` untuk
  popover, `--shadow-lg` untuk dialog. Di gelap bayangan lebih pekat.

---

## 5. Komponen kunci

| Komponen | Aturan |
|---|---|
| Tombol utama | Latar `--btn-primary-bg`, teks `--btn-primary-text`, hover `--btn-primary-bg-hover`. Satu per layar. |
| Tombol sekunder | Latar `--bg-tertiary`, teks `--text-secondary`, border `--border-color`. |
| Link | Warna `--link-color` (atau `--accent-text`), garis bawah, offset 2px. |
| Focus | Outline/ring 2px `--accent` (beberapa tempat `--focus-ring`); wajib untuk semua elemen interaktif. |
| Input | Latar `--bg-input`, border `--border-color`, focus border `--accent`. |
| Item sidebar aktif | Latar `--sidebar-active-pill` atau `--bg-active`. |
| Drop indicator | Garis/border `--accent` (board kolom drop: border `--accent` + latar `color-mix` 15%). |
| Seleksi teks | `::selection` `color-mix` 30% `--accent` (token `--selection-bg` tersedia). |
| Error | Teks `--danger`, latar `--danger-soft`. |
| Scrim dialog | `--overlay-scrim` atau `rgba(0,0,0,0.55)`; modal utama saat ini memakai `rgba(0,0,0,0.55)` + backdrop-filter. |
| Chip label | Teks/border `--label-<nama>`, latar netral (`--bg-tertiary`), radius full, font `--fs-xs`; selected menambah latar `--label-<nama>-soft`. |
| Kartu (board task) | `--bg-elevated`, border `--border-color`, radius `--radius-md`, body flex kolom (judul, labels wrap, tanggal); board 620px, kolom scroll mandiri. |
| Tanggal tenggat | `--text-tertiary` default, `--danger` kalau lewat, `--warning` untuk hari ini/H-1. |

Target sentuh minimal 44×44px di layar sentuh (`--touch-target`).

### 5.1 Z-index (aktual per v1.10.0)

Token `--z-*` di `tokens.css` ada, tetapi komponen saat ini memakai angka
langsung. Lapisan yang berjalan:

| Nilai | Stakeholder |
|---|---|
| 100 / 101 | `.slash-menu-overlay` / `.slash-menu`, `.share-popover`, `.lang-switcher-menu` |
| 199 / 200 | `.sidebar-overlay` / `.sidebar--mobile`, `.sidebar--narrow` |
| 290 / 295 | `.user-popover-overlay` / `.user-menu-popover` |
| 300 / 301 | `.workspace-settings-overlay` / `.workspace-settings` |
| 310 / 315 | `.icon-picker-overlay` / `.icon-picker-modal` |
| 390 / 400 | `.link-popover-overlay` / `.link-popover-panel` |
| 900 | `.trash-backdrop` |
| 1050 | `.format-toolbar` |
| 1100 | `.context-menu`, `.cover-picker-backdrop` |
| 1200 | `.shortcuts-overlay`, `.trash-toast` |
| 2000 | `.search-backdrop` |
| 2100 | `.event-modal-backdrop`, `.import-modal-backdrop` |
| 2200 | `.confirm-backdrop` (di atas modal event/task, agar konfirmasi hapus tidak tertutup) |
| 10000 | `.media-lightbox` |

---

## 6. Logo dan branding

Aset di `public/` (di-render inline di `src/components/Logo.tsx` agar
`currentColor` mengikuti tema):

| File | Pakai untuk |
|---|---|
| `logo-mark.svg` | Mark saja, `currentColor` (adaptif tema). |
| `logo-mark-color.svg` | Mark saja, warna tetap. **Favicon tab browser** (`index.html`). |
| `logo-color.svg` | Mark + logotype, warna tetap. Latar terang. Dipakai README. |
| `logo-mono.svg` | Mark + logotype, `currentColor`. Adaptif terang/gelap. |
| `logo-word-color.svg` | Wordmark saja, warna tetap (charcoal). |
| `logo-word-cream.svg` | Wordmark saja, krem — untuk latar gelap (README `prefers-color-scheme: dark`). |
| `logo-word-mono.svg` | Wordmark saja, `currentColor`. |

Aturan:

- Di latar terang, pakai `logo-color.svg` (atau varian mono dengan
  `--text-primary`). Di latar gelap, `logo-word-cream.svg` / `logo-mono.svg`
  dengan `--text-primary`.
- Favicon memakai `logo-mark-color.svg` (keputusan T18); `logo-mark.svg` tetap
  ada sebagai varian adaptif.
- Area kosong di sekitar logo minimal sama dengan tinggi huruf "x" dari
  logotype.
- Tinggi minimum: 24px untuk mark saja, 32px untuk logo lengkap.
- Jangan mengubah warna mark, memiringkan, atau memberi bayangan.
- Huruf hantu "a" selalu berupa outline hairline. Jangan menebalkan garisnya.

---

## 7. Tema, bahasa, dan breakpoint

- Tema default **terang**; gelap aktif bila `<html data-theme="dark">`.
  Pilihan disimpan di `localStorage` (`parasti_theme`). Pertama kali buka,
  ikuti `prefers-color-scheme`.
- Warna ikon kustom per tema (auto/custom) disimpan di `localStorage`
  (`parasti_icon_mode_*`, `parasti_icon_color_*`); saat custom, properti
  `--icon-color`, `--accent`, `--accent-hover`, `--link-color` di-override di
  root.
- Bahasa: EN / ES / ID (`src/i18n/{en,es,id}.ts`), default `en`, disimpan di
  `localStorage` (`app_language`). Ketiga file wajib sama kuncinya (dicek
  `scripts/check-i18n.ts`).
- Breakpoint aktual (CSS variable tidak bisa di `@media`; saat ini ada beberapa
  nilai berbeda):
  - `max-width: 900px` — layout utama/board kalender
  - `max-width: 767px` / `768px` — mobile (page view, shared, outline rail)
  - `max-width: 640px` / `639px` — label list, editor columns
  - `max-width: 600px` — kalender year grid
  - `max-width: 480px` — media/lightbox
  - `@media (hover: none)` — target sentuh
  - `@media (prefers-reduced-motion: reduce)` — matikan animasi upload
- Catatan: standarkan ke 900 / 768 / 640 saat menyentuh file terkait; nilai
  lain adalah sisa yang belum diseragamkan.

---

## 8. Aturan untuk kontributor

1. Sebelum menulis warna atau ukuran baru, cek apakah sudah ada token di
   `tokens.css`.
2. Jika belum ada, tambahkan token di `tokens.css` lebih dulu, lalu pakai
   namanya di komponen.
3. Setiap warna teks baru wajib dicek kontrasnya terhadap latar tempat ia
   dipakai, dan hasilnya dicatat di §2.4.
4. Jangan menambah warna aksen baru. Terakota satu-satunya aksen; warna
   tambahan hanya untuk label pengguna dan status (danger/warning).
5. Hindari `#000`, `#fff`, atau abu-abu netral. Gunakan token hangat. (Sisa
   hardcode di modal lama seperti `AdminUsersModal`/`ApiTokenModal` adalah
   utang teknis yang belum dimigrasi.)
6. Setiap teks UI baru masuk ke `src/i18n/en.ts`, `es.ts`, dan `id.ts` dengan
   kunci sama persis.
7. Setiap perubahan token dicatat di changelog rilis atau commit message
   dengan alasannya.
8. Nilai dan token tidak dipakai tetap dipertahankan bila berasal dari
   kompatibilitas Markflare; jangan hapus tanpa memastikan tidak ada pemakai.

---

## 9. Migrasi dari Markflare (sudah selesai)

| Dari Markflare | Menjadi Parasti |
|---|---|
| `--accent: #F38020` | `--accent: #C05A3C` (token dari `tokens.css`) |
| `rgba(243, 128, 32, …)` hardcoded | `var(--accent-soft)` atau `var(--focus-ring)` |
| `rgba(35, 131, 226, …)` hardcoded (subpage, input focus, seleksi) | `var(--accent-soft)` atau `var(--selection-bg)` |
| `var(--color-blue, …)` (seleksi blok) | `var(--selection-bg)` |
| Tombol login `color: #ffffff` | `var(--btn-primary-text)` |
| `.login-ambient-glow` oranye | Glow `--accent-soft` |
| Font system untuk judul | `var(--font-display)` |
| `public/logo.svg`, `public/logo-mark.svg` | Ganti dengan aset Parasti |

Cara cek: cari `#` dan `rgba(` di `src/` dan pastikan hanya `tokens.css` serta
fallback inline style yang tersisa. (Per v1.9.0 masih ada 443 kemunculan warna
mentah di `src/index.css` + `src/styles/*.css` di luar `tokens.css`; sebagian
besar nilai hover/varian tema lama dan fallback `var(--x, #hex)`. Migrasikan
bertahap saat menyentuh komponen terkait.)
