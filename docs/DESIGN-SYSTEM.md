# Nimbus UI Design System & Layout Reference

A field guide to every visual element in Nimbus, why it looks the way it does, and how to
rebuild the same clean, dense, dark-first interface in another project.

> **Stack:** React 19 + TypeScript + Vite, Tailwind CSS v4, Geist / Geist Mono,
> `lucide-react` icons, `clsx` + `tailwind-merge`. No component library — all primitives
> live in `src/components/ui.tsx` (~670 lines) and all tokens in `src/index.css` (~320 lines).

---

## 1. Design philosophy

| Principle | How it shows up |
|---|---|
| **Dark-first, low-glare** | Near-black `oklch(0.09 …)` background, one warm accent, no pure white surfaces. |
| **One accent color** | Amber/gold `--primary`. Everything interactive uses it; everything else is neutral. |
| **Density with air** | 12–14 px body text, 9–11 px metadata, but generous 16–24 px card padding. |
| **Surfaces, not borders** | Depth comes from layered translucent cards (`glass-card`) plus 30–50 % borders. |
| **Motion is feedback** | 160–240 ms fades/rises/zooms. Never decorative loops except a 1.8 s skeleton shimmer and pulse ring. |
| **Everything is a card** | Page sections are `rounded-2xl` glass panels; the grid is the layout system. |
| **Progressive disclosure** | `declutter` preference, collapsed "advanced" filters, hover-only card actions, tabs inside admin. |
| **Accessible by default** | 3 px ring focus, `aria-*` on custom controls, focus trap in modals, reduced-motion override. |

### Inspiration map

- **shadcn/ui** — token names (`--background`, `--card`, `--primary`, `--ring`, `--radius`),
  button/badge/input variant APIs, CSS-variable-driven theming.
- **Vercel / Geist** — typeface, tight tracking on headings, mono for identifiers, restrained palette.
- **Linear** — compact uppercase eyebrows, 2 px dot status markers, tab/segmented controls.
- **Raycast / Vercel dashboards** — glassmorphism at low opacity, 1 px hairline borders, card grids.
- **Zipline** — functional inspiration (file sharing / ShareX); Nimbus deliberately diverges visually.
- **Tailwind CSS v4** — `@theme inline` token bridge, `@custom-variant dark`, OKLCH colors.

---

## 2. Design tokens

All colors are OKLCH for perceptually even lightness. Defined once in `:root`, exposed to
Tailwind with `@theme inline`.

```css
:root {
  --background: oklch(0.09 0.01 260);   /* page, near-black with a blue-grey cast */
  --foreground: oklch(0.95 0 0);        /* primary text, never #fff */

  --card: oklch(0.12 0.01 260);         /* raised surfaces */
  --card-foreground: oklch(0.95 0 0);
  --popover: oklch(0.12 0.01 260);      /* menus, dropdowns */
  --popover-foreground: oklch(0.95 0 0);

  --primary: oklch(0.75 0.15 55);       /* warm amber — the only accent */
  --primary-foreground: oklch(0.12 0.01 260);

  --secondary: oklch(0.18 0.01 260);    /* hover fills, chips */
  --secondary-foreground: oklch(0.9 0 0);

  --muted: oklch(0.2 0.01 260);
  --muted-foreground: oklch(0.6 0.02 260); /* all secondary text */

  --accent: var(--primary);             /* same hue, used for highlights */
  --accent-foreground: var(--primary-foreground);

  --destructive: oklch(0.55 0.2 25);    /* red — delete, quarantine, errors */
  --destructive-foreground: oklch(0.95 0 0);

  --success: oklch(0.7 0.15 145);       /* green — online, healthy, copied */
  --success-foreground: oklch(0.12 0.01 260);

  --warning: oklch(0.78 0.14 75);       /* amber-yellow — locked, degraded */
  --warning-foreground: oklch(0.12 0.01 260);

  --border: oklch(0.25 0.01 260);
  --input: oklch(0.18 0.01 260);
  --ring: oklch(0.75 0.15 55);

  --chart-1: oklch(0.75 0.15 55);       /* amber   */
  --chart-2: oklch(0.7 0.15 145);       /* green   */
  --chart-3: oklch(0.769 0.188 70.08);  /* gold    */
  --chart-4: oklch(0.627 0.265 303.9);  /* violet  */
  --chart-5: oklch(0.645 0.246 16.439); /* rose    */

  --radius: 0.75rem;                    /* 12 px base radius */
}
```

### Radius scale

| Token | Value | Used for |
|---|---|---|
| `rounded-md` | 6 px | buttons, inputs, selects, small controls |
| `rounded-lg` | 8 px | tabs, segmented control, nav items, thumbnails |
| `rounded-xl` | 12 px | icon tiles, list rows, inner panels, toasts |
| `rounded-2xl` | 16 px | **the standard card / modal / empty state** |
| `rounded-3xl` | 24 px | hero panels, big illustration tiles |
| `rounded-full` | 9999 px | badges, chips, avatars, switches, progress bars |

Derived tokens: `--radius-sm` (8 px), `--radius-md` (10 px), `--radius-lg` (12 px),
`--radius-xl` (16 px).

### Typography

```css
--font-sans: "Geist Variable", ui-sans-serif, system-ui, sans-serif;
--font-mono: "Geist Mono Variable", ui-monospace, SFMono-Regular, monospace;
--text-2xs: 0.625rem;          /* 10 px metadata */
--text-2xs--line-height: 0.875rem;
--breakpoint-xs: 24rem;        /* 384 px */
```

| Role | Classes |
|---|---|
| Hero H1 | `text-4xl sm:text-6xl font-semibold leading-[0.98] tracking-[-0.055em]` |
| Page H1 | `text-xl sm:text-2xl font-bold tracking-tight` |
| Section H2 | `text-sm font-semibold` |
| Card title | `text-sm font-semibold` |
| Body | `text-xs sm:text-sm leading-relaxed text-muted-foreground` |
| Label | `text-xs font-medium` |
| Metadata | `text-2xs text-muted-foreground` |
| Eyebrow | `text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground` |
| Code / IDs | `font-mono text-[10px]` or `text-2xs` |
| Numbers | add `tabular-nums` |

Body feature settings: `font-feature-settings: "ss01" on, "cv01" on;`
`text-rendering: optimizeLegibility;`

### Spacing rhythm

- Page container: `mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6` (auth/status use `max-w-5xl`).
- Card padding: `p-3.5` / `p-4` for compact, `p-5` / `p-6` for forms and modals.
- Card grid gaps: `gap-2` (stat tiles), `gap-3` (cards), `gap-3 sm:gap-4` (sections).
- Vertical rhythm: `space-y-4` between sections, `mb-5` under page headers.
- Borders between rows: `divide-y divide-border/30`.

---

## 3. Utility layer

These are the only custom CSS classes. Everything else is Tailwind utilities.

```css
.glass        /* border-border/50, bg-card/70, blur(18px) saturate(1.08) — sticky header */
.glass-card   /* border-border/40, bg-card/60, shadow-xl shadow-black/20, blur(14px) — all cards */
.glass-input  /* border-border/30, bg-input/50 */
.eyebrow      /* 10px bold uppercase tracking-[0.16em] muted */
.focus-ring   /* outline-none + ring 3px ring/50 on focus-visible */
.no-scrollbar /* hides scrollbars on tab strips and nav */
.card-hover   /* 200ms transition, hover:border-primary/30 */
```

### Background textures

```css
.hairline-grid /* 40×40 px 1 px grid, border @ 30 % opacity — used at 14–22 % wrapper opacity */
.checkerboard  /* 18 px dark checkerboard — media preview surfaces in FileDetail */
```

### Animations

| Class | Keyframe | Duration / easing | Use |
|---|---|---|---|
| `.animate-fade-in` | opacity 0→1 | 160 ms ease-out | modal scrim |
| `.animate-zoom-in` | opacity + translateY(8px) scale(.985) | 180 ms cubic-bezier(.22,1,.36,1) | modal panel |
| `.animate-rise` | opacity + translateY(6px) | 240 ms cubic-bezier(.22,1,.36,1) | dropdowns, toasts |
| `.skeleton` | gradient sweep | 1.8 s linear infinite | loading placeholders |
| `.pulse-ring` | box-shadow ring expand | 1.8 s ease-out infinite | live/active indicator |

Global reduced-motion rule collapses every animation/transition to `0.01ms`.

### Base-layer behavior

- `::selection` = primary @ 26 % over foreground text.
- Custom scrollbars: 10 px, transparent track, rounded border @ 80 %, 3 px background inset.
- `:focus-visible` outline removed globally; components opt into the ring.
- Mobile: inputs/selects/textareas forced to `16px` to prevent iOS zoom; glass cards and
  modal panels become `1rem` radius; `overflow-x: hidden` on body; tap highlight removed.

---

## 4. Component inventory

All primitives are exported from `src/components/ui.tsx`.

### 4.1 Button

```tsx
<Button variant="default" size="sm">Upload</Button>
<Button variant="ghost" size="iconSm"><X /></Button>
// Non-button usage:
<a className={buttonStyles({ variant: 'outline', size: 'sm' })}>Open</a>
```

Base: `inline-flex items-center justify-center gap-2 rounded-md text-sm font-medium
transition-all disabled:opacity-50 focus-visible:ring-[3px] ring/50`, icons default to `size-4`.

| Variant | Look |
|---|---|
| `default` | solid amber, dark text, `shadow-sm` |
| `secondary` | neutral `--secondary` fill |
| `outline` | transparent w/ `border-input`, hover border+fill |
| `ghost` | muted text, hover `secondary` fill |
| `destructive` | solid red |
| `link` | amber text, underline on hover |

| Size | Box |
|---|---|
| `default` | `h-9 px-4` |
| `sm` | `h-8 rounded-md px-3` |
| `lg` | `h-10 px-6` |
| `icon` | `size-9` |
| `iconSm` | `size-8` |

### 4.2 Input / Textarea / Select / Label

- Height `h-9` (select & input), `min-h-20` textarea, `rounded-md`,
  `border-input bg-input/30`, `text-sm`, `shadow-xs`.
- Focus: `border-ring` + `ring-[3px] ring/50`.
- `Label`: `text-xs font-medium`, optional right-aligned `hint` in muted text.
- Search fields use an absolutely positioned lucide icon inside a `relative` wrapper and
  `pl-9` on the input.
- Password fields reserve `pr-10` for an eye toggle button.

### 4.3 Badge

`rounded-full border px-2 py-0.5 text-2xs font-bold uppercase tracking-wider`

| Variant | Colors |
|---|---|
| `default` | primary @ 15 % bg / 20 % border / primary text |
| `secondary` | secondary fill, neutral text |
| `outline` | transparent, muted text |
| `success` | green tint |
| `warning` | warning tint |
| `destructive` | red tint |

Used for roles, statuses, counts, "Admin", "Quarantined", "Locked", file kinds.

### 4.4 CopyButton

Ghost icon button that swaps `Copy` → `Check` (success color) for 1.6 s after copying.
Always `stopPropagation` so it works inside clickable cards. Accepts `size`, `variant`,
`label`, `onCopied`.

### 4.5 Modal

- Portal to `document.body`, `z-[100]`, scrim `bg-black/70 backdrop-blur-sm`, `p-3 sm:p-6`.
- Panel: `max-w-lg` (override with `max-w-md`, `max-w-xl`, `max-w-2xl`, `max-w-3xl`,
  `max-w-5xl`), `max-h-[calc(100dvh-1.5rem)]`, `rounded-2xl`, `bg-card/95`,
  `shadow-2xl shadow-black/50`, `animate-zoom-in`.
- Structure: header (`border-b`, title + description + close) → scrollable body (`p-5`) →
  optional footer (`border-t bg-background/25`, right-aligned actions).
- Behavior: locks body scroll, Escape closes, Tab/Shift-Tab focus trap, autofocuses the first
  field. Clicking the scrim closes; clicking the panel does not.
- Props: `open`, `onClose`, `title`, `description`, `footer`, `className`,
  `bodyClassName`, `hideClose`.

### 4.6 ConfirmDialog

Thin wrapper over `Modal` at `max-w-md`: ghost Cancel + destructive confirm with spinner,
plus a red warning strip (`border-destructive/25 bg-destructive/10`, "cannot be undone").

### 4.7 Toast

- Bottom-right on desktop, full-width bottom on mobile, `z-[120]`, max 4 stacked.
- `rounded-xl bg-card/95 backdrop-blur-xl shadow-2xl animate-rise`, tone-tinted border.
- Leading 6×6 tinted circle with icon (`Check` / `X` / `Info`), title + optional description,
  dismiss X.
- Auto-dismiss: 4.2 s success/info, 6.5 s error. API: `ToastProvider` + `useToast().notify()`.

### 4.8 EmptyState

`glass-card rounded-2xl px-6 py-12 text-center`; 12×12 rounded-2xl icon tile, title,
max-w-sm muted description, optional action. Used for no files, no reports, no results.

### 4.9 Segmented control

One container `rounded-lg border bg-input/30 p-0.5`; options are `h-7 rounded-md px-2.5
text-xs`; active = `bg-primary/15 text-primary`; inactive = muted with secondary hover.
Used for grid/list and time ranges.

### 4.10 Tabs

Scrollable strip (`no-scrollbar`) of `h-8 rounded-lg px-2.5 text-xs` buttons, optional icon and
count badge (`bg-primary/15 text-[9px]`). Active = primary tint. Used across Admin console.

### 4.11 Switch

`h-5 w-9 rounded-full`, `bg-primary` when on / `bg-input` when off, 16 px thumb translating
18 px, plus `role="switch"`, `aria-checked`, focus ring.

### 4.12 ProgressBar

`h-1.5 rounded-full bg-secondary` track, width-animated fill (`300ms`), tone
`primary` / `success` / `destructive`. Used for upload progress and quota meters.

### 4.13 Spinner & SpinnerBlock

`LoaderCircle` with `animate-spin text-primary`; block variant is a centered glass card with
label (`role="status" aria-live="polite"`).

### 4.14 FileCard & FileRow

**Card** (`glass-card rounded-2xl`, hover border primary/30):
- `aspect-[16/10]` preview area, image `object-cover` with 500 ms `scale-[1.025]` on hover.
- Non-image fallback: hairline-grid + 12×12 icon tile + uppercase extension label.
- Top-left overlay chips (black/45 + backdrop blur): kind, Locked, Temporary, Quarantined, owner.
- Top-right hover toolbar (translate + fade in): copy, open, delete.
- Bottom-left mono file slug with blurred dark chip.
- Body: name (hover → primary), extension · size · dimensions, copy button; footer row with
  relative time, folder chip, view count, overflow button.
- Gradient scrim `from-black/55` over the preview for legibility.

**Row** (used in list view and admin tables): 44 px preview thumb, name + metadata,
owner/folder badges, right-aligned time/views/actions, `hover:bg-secondary/30`.

---

## 5. Layout patterns

### 5.1 App shell

```
┌────────────────────────────────────────────────────────┐
│ sticky glass header: logo · nav · Upload · avatar menu  │  z-50
├────────────────────────────────────────────────────────┤
│ <main class="mx-auto max-w-6xl px-3 py-4 sm:px-4 sm:py-6">│
│   page header (eyebrow + h1 + description + actions)     │
│   content grid                                           │
│ </main>                                                  │
├────────────────────────────────────────────────────────┤
│ footer: site name · version · status link               │
└────────────────────────────────────────────────────────┘
        mobile: fixed bottom tab bar (md:hidden)
```

- Header: `glass sticky top-0 z-50`, inner `max-w-6xl`, 32 px logo tile + wordmark
  ("Self-hosted" eyebrow), pill nav items (`h-9/10 rounded-lg`, active `bg-primary/15
  text-primary`), primary Upload button, avatar dropdown (`w-60 rounded-xl bg-popover/95
  backdrop-blur-xl`, sections divided by `border-b`).
- Mobile nav: fixed bottom bar, 3–4 equal tabs, icon + 9 px label, active = primary +
  soft drop-shadow.
- Footer: `border-t bg-muted/20`, 10 px text, version and status link. `declutter` hides extras.

### 5.2 Page header

```tsx
<div className="mb-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
  <div>
    <div className="flex items-center gap-2">
      <span className="size-1.5 rounded-full bg-success" />
      <span className="eyebrow">Workspace online</span>
    </div>
    <h1 className="mt-2 text-xl font-bold tracking-tight sm:text-2xl">Library</h1>
    <p className="mt-1 max-w-lg text-xs leading-relaxed text-muted-foreground sm:text-sm">
      Screenshots, clips, and files — stored on your server, shared with a link.
    </p>
  </div>
  <div className="flex items-center gap-2">{/* outline + primary actions */}</div>
</div>
```

Dot colors: success = online, primary = developer/tools, warning = trust & safety.

### 5.3 Card grid

- Gallery: `grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4`.
- Two-column sections: `grid gap-3 sm:gap-4 lg:grid-cols-2`.
- Asymmetric: `lg:grid-cols-[minmax(0,1.2fr)_minmax(0,.8fr)]` (settings, reports).
- Stat strips: `grid grid-cols-2 gap-2 lg:grid-cols-6` (admin) or `lg:grid-cols-5`.
- Feature trio: `grid gap-3 sm:grid-cols-3` of clickable cards.

### 5.4 Section card (the workhorse)

```tsx
<section className="glass-card rounded-2xl">
  <div className="flex items-center justify-between border-b border-border/40 px-4 py-3.5">
    <div className="flex items-center gap-2.5">
      <Users className="size-4 text-primary" />
      <h2 className="text-sm font-semibold">Recent accounts</h2>
    </div>
    <button className="text-2xs font-medium text-primary hover:underline">Manage users</button>
  </div>
  <div className="divide-y divide-border/30">…rows…</div>
</section>
```

Header variant with subtitle: icon + stack of `h2` + `text-2xs text-muted-foreground` line,
optional control on the right (`Select`, `Tabs`, button).

### 5.5 Hero panel (Home / auth)

`relative overflow-hidden rounded-3xl border border-border/50 bg-gradient-to-br
from-card/80 via-card/40 to-background px-5 py-8 shadow-2xl sm:px-10 sm:py-12`
with two decorative layers:
1. blurred accent orb: `-right-24 -top-32 size-80 rounded-full bg-primary/10 blur-3xl`
2. `hairline-grid` overlay at `opacity-[0.14]`

Two-column hero: `lg:grid-cols-[1.05fr_0.95fr]` — copy left, dropzone right.
Pill eyebrow: `rounded-full border border-primary/20 bg-primary/[0.07] px-3 py-1
text-2xs uppercase tracking-[0.14em] text-primary`.

### 5.6 Dropzone

`rounded-2xl border border-dashed px-5 py-10 text-center`; default
`border-border/70 bg-background/35`; hover `border-primary/45 bg-primary/[0.04]`;
dragging `border-primary bg-primary/10 shadow-lg shadow-primary/10`.
Contents: 56 px icon tile (`rounded-2xl border-primary/20 bg-primary/10 text-primary`),
"Drop files here", "or click to browse", a fake primary button (pointer-events-none),
optional limits footnote in 10 px.

### 5.7 Auth layout (Login)

Split screen `lg:flex-row`:
- **Left** (hidden below lg): logo, marketing headline (one line muted, one line primary),
  feature trio, a mock "Recent captures" glass preview card, footer line.
- **Right**: fixed `lg:w-[480px]`, `border-l border-border/30`, centered `max-w-sm` form:
  eyebrow → h2 → description → stacked labeled inputs → full-width primary button with
  arrow → "or" divider → passkey button → secondary links.
- Shared: `hairline-grid` overlay at 18–22 % opacity, `min-h-dvh`.

Setup wizard reuses the split but swaps the right panel for a 2-step card with a stepper
(circle numbers, primary for done/current, `h-px` connectors) and inline help callouts
(`rounded-xl border-primary/20 bg-primary/[0.05]`).

Register / invite page: single centered `max-w-md` glass card over the hairline grid.

### 5.8 File detail (large modal)

`max-w-5xl`, two columns `lg:grid-cols-[minmax(0,1fr)_340px]`:
- Left: preview stage on `.checkerboard`, `min-h-[280px] lg:min-h-[540px]`, media
  `max-h-[58vh] rounded-lg shadow-2xl`; typed renderers for image / video / audio /
  PDF-style frame / generic file icon.
- Right: scrollable metadata panel — title, chips, action buttons (copy/open/edit/
  quarantine/delete), definition list of size, type, dimensions, uploader, dates, views,
  folder, share URL. Metadata rows are `flex justify-between gap-3 text-xs` with icon labels.

### 5.9 Admin console

- Page header + `Tabs` (overview, users, invite, reports, quarantine, bans, stats, backups,
  server, settings).
- Overview: 6 stat cards (icon, big number, uppercase label, note, chevron if clickable,
  warning color when > 0), then two list cards (recent accounts / recent files), then two
  clickable "managed serving / backups" cards.
- Tables are card + `divide-y` rows, not `<table>`; grid columns via
  `sm:grid-cols-[130px_110px_minmax(0,1fr)_140px_44px_62px]`.
- Forms: label + control stacks inside `grid gap-3 sm:grid-cols-2/3/4`, primary submit
  button right-aligned, inline destructive error box.

### 5.10 Charts

Hand-rolled SVG, no chart library. `viewBox="0 0 100 60"`, `preserveAspectRatio="none"`,
`h-28`, 4 dashed grid lines at `strokeWidth 0.35`, gradient area fill (32 % → 0 %),
`polyline` at 1.8 px with `vectorEffect="non-scaling-stroke"`, 1.4 px circles with native
`<title>` tooltips. Panel wrapper: `rounded-xl border bg-input/15 p-3.5` with uppercase
title, `text-lg font-semibold tabular-nums` total, and a 2 px colored dot.

---

## 6. Page-by-page reference

| Page | Layout |
|---|---|
| **Home** | Public hero (2-col, dropzone right) → 3 feature cards → footnote. Unauthenticated variant shows "Sign in" header. |
| **Library** | Header + ShareX/Upload actions → drop bar (declutter) or filter bar (search, kind, folder, sort, view segmented) → grid or list with load-more. |
| **File detail** | `max-w-5xl` modal, preview left / metadata right. |
| **Short links** | Create form card + list of link rows with status badge, copy, inline enable toggle, edit modal, delete. |
| **Reports** | `lg:grid-cols-[minmax(0,.9fr)_minmax(0,1.1fr)]`: submit form card + your reports list. |
| **API & clients** | Header + token badge → split card (endpoint table / snippet tabs) → token creation + list. |
| **Settings** | Tabbed: profile card, preferences, usage meters, security, folders, sessions/tokens. `lg:grid-cols-2` sections. |
| **Status** | Health banner (green/amber tinted) → 4 check cards → instance + storage definition lists. Standalone public variant. |
| **Admin** | Tab strip → stat cards → list cards → forms; extensive modals for user create/edit, invite, report review, quarantine, Caddy log. |
| **Login / Setup / Register / Drop** | Centered or split auth shells over hairline grid. |

---

## 7. Interaction & accessibility rules

1. **Focus** — every interactive element gets
   `focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none`.
   Cards that contain buttons use `focus-visible:ring-inset`.
2. **Hit targets** — icon buttons are `size-8` minimum, primary actions `h-9`.
3. **Hover affordances** — borders shift to `primary/30`, ghost fills to `secondary`,
   destructive actions use `hover:bg-destructive/10 hover:text-destructive`.
4. **Hover-only actions** — card toolbars stay hidden until `group-hover` or
   `group-focus-within`, and translate 4 px up while fading in. Never keyboard-inaccessible.
5. **Loading** — spinner inline in buttons; `SpinnerBlock` for full sections; `skeleton`
   for content placeholders.
6. **Empty states** — always icon + title + explanation + optional action.
7. **Destructive confirmation** — `ConfirmDialog` with an explicit irreversible warning.
8. **Custom controls** — `role="switch"`, `aria-checked`, `aria-current="page"`,
   `aria-expanded`, `aria-haspopup`, `aria-label` on icon-only buttons.
9. **Toasts** are `aria-live="polite"`; status spinners use `role="status"`.
10. **Reduced motion** is honored globally.

---

## 8. Copy & tone

- Sentence case everywhere except uppercase eyebrows/badges/labels.
- Short, concrete, second person: "Drop files here", "or click to browse",
  "Your files, your storage".
- Eyebrows are 1–2 words: "Workspace online", "Developer tools", "Trust & safety",
  "Server control", "System health".
- Metadata separators are `·` with `text-muted-foreground/50`.
- Errors are plain sentences in a `border-destructive/30 bg-destructive/10` box.

---

## 9. Replication starter

Minimal setup to get 80 % of the look in a fresh Tailwind v4 + React project.

**Install**

```bash
npm i clsx tailwind-merge lucide-react @fontsource-variable/geist @fontsource-variable/geist-mono
npm i -D tailwindcss @tailwindcss/vite
```

**`src/index.css` skeleton**

```css
@import "@fontsource-variable/geist";
@import "@fontsource-variable/geist-mono";
@import "tailwindcss";

@custom-variant dark (&:is(.dark *));

:root {
  --background: oklch(0.09 0.01 260);
  --foreground: oklch(0.95 0 0);
  --card: oklch(0.12 0.01 260);
  --popover: oklch(0.12 0.01 260);
  --primary: oklch(0.75 0.15 55);
  --primary-foreground: oklch(0.12 0.01 260);
  --secondary: oklch(0.18 0.01 260);
  --secondary-foreground: oklch(0.9 0 0);
  --muted: oklch(0.2 0.01 260);
  --muted-foreground: oklch(0.6 0.02 260);
  --destructive: oklch(0.55 0.2 25);
  --success: oklch(0.7 0.15 145);
  --warning: oklch(0.78 0.14 75);
  --border: oklch(0.25 0.01 260);
  --input: oklch(0.18 0.01 260);
  --ring: oklch(0.75 0.15 55);
  --radius: 0.75rem;
}

@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --color-card: var(--card);
  --color-popover: var(--popover);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary);
  --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted);
  --color-muted-foreground: var(--muted-foreground);
  --color-destructive: var(--destructive);
  --color-success: var(--success);
  --color-warning: var(--warning);
  --color-border: var(--border);
  --color-input: var(--input);
  --color-ring: var(--ring);
  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);
  --text-2xs: 0.625rem;
  --text-2xs--line-height: 0.875rem;
  --font-sans: "Geist Variable", ui-sans-serif, system-ui, sans-serif;
  --font-mono: "Geist Mono Variable", ui-monospace, monospace;
}

@layer base {
  * { @apply border-border outline-ring/50; }
  html { color-scheme: dark; background: var(--background); }
  body {
    @apply bg-background text-foreground antialiased;
    font-feature-settings: "ss01" on, "cv01" on;
  }
  ::selection { background: color-mix(in oklch, var(--primary) 26%, transparent); }
}

@layer components {
  .glass      { @apply border border-border/50 bg-card/70; backdrop-filter: blur(18px) saturate(1.08); }
  .glass-card { @apply border border-border/40 bg-card/60 shadow-xl shadow-black/20; backdrop-filter: blur(14px); }
  .eyebrow    { @apply text-2xs font-bold uppercase tracking-[0.16em] text-muted-foreground; }
}

@keyframes zoom-in { from { opacity: 0; transform: translateY(8px) scale(.985); } to { opacity: 1; transform: none; } }
.animate-zoom-in { animation: zoom-in 180ms cubic-bezier(.22,1,.36,1) both; }
```

**Then build in this order**

1. `cn()` helper (`clsx` + `twMerge`).
2. Tokens + `glass-card` + `eyebrow`.
3. `Button` variants/sizes, `Input`, `Label`, `Badge`.
4. `Modal` (portal + scroll lock + focus trap) and `Toast`.
5. App shell: sticky glass header + `max-w-6xl` page container + footer.
6. Page header block, section card, stat card.
7. Feature card / empty state / spinner block.
8. File/gallery card with overlay chips and hover toolbar.
9. Tables as `divide-y` cards, tab/segmented controls, switches.
10. Charts as small SVG components.

---

## 10. Quick do / don't

| Do | Don't |
|---|---|
| Use `glass-card rounded-2xl` for sections | Mix in solid bright backgrounds |
| Keep one accent (`primary`) per view | Introduce a second brand color |
| Use `text-muted-foreground` for secondary copy | Use low-opacity foreground for text |
| Animate 160–240 ms on enter only | Add looping decorative motion |
| Show one primary action per header | Stack 3+ solid buttons |
| Use `divide-y divide-border/30` for lists | Draw heavy table borders |
| Hide secondary metadata on small screens | Let rows wrap into noise |
| Reserve destructive color for danger only | Use red for emphasis |
| Put limits/hints in `text-2xs` | Use body text for footnotes |

---

*Generated from the Nimbus source (`src/index.css`, `src/components/ui.tsx`,
`src/components/*`, `src/pages/*`). Everything here is copy-pasteable Tailwind v4.*
