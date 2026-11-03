# Nimbus UI reference — color, type & components

This is the design reference used for Nimbus, derived from the IMDber 2.0.0
visual language. Nimbus implements the same dark glass, amber accent, compact
typography, and responsive behavior with its own React/Vite component set.

## Stack

- Next.js 16 App Router, React 19, TypeScript
- Tailwind CSS v4 (CSS-first config, `@theme inline`)
- shadcn/ui-style primitives on Radix UI
- Lucide icons
- Geist Sans + Geist Mono via `next/font/google`
- `class-variance-authority` + `clsx` + `tailwind-merge`
- Dark theme only (`<html className="dark">`)

Install the visual dependencies:

```bash
npm i lucide-react class-variance-authority clsx tailwind-merge \
  @radix-ui/react-slot @radix-ui/react-dialog @radix-ui/react-dropdown-menu \
  @radix-ui/react-select @radix-ui/react-switch @radix-ui/react-checkbox \
  @radix-ui/react-label @radix-ui/react-toast
npm i -D tailwindcss @tailwindcss/postcss
```

---

## 1. Visual character

IMDber feels like a dark cinema library:

- Near-black blue-grey background, not pure black
- Warm amber/orange accent, like a marquee light
- Soft translucent “glass” panels over the background
- Large rounded corners (12–16 px), subtle borders, restrained shadows
- Dense information, but generous vertical spacing
- Small uppercase status labels with letter-spacing
- Amber used for ratings, active navigation and primary actions
- Green used only for “On Plex”/success
- Red used only for destructive actions/errors
- No gradients across whole pages; only small amber button accents

The design is intentionally **dark-only**. Do not add a light theme unless the
tokens are redesigned properly.

---

## 2. Theme tokens

These are defined once in `app/globals.css` under `:root`. The app is dark-only,
so there is no separate `.dark` token block.

```css
:root {
  --background: oklch(0.09 0.01 260);
  --foreground: oklch(0.95 0 0);

  --card: oklch(0.12 0.01 260);
  --card-foreground: oklch(0.95 0 0);
  --popover: oklch(0.12 0.01 260);
  --popover-foreground: oklch(0.95 0 0);

  --primary: oklch(0.75 0.15 55);
  --primary-foreground: oklch(0.12 0.01 260);

  --secondary: oklch(0.18 0.01 260);
  --secondary-foreground: oklch(0.9 0 0);

  --muted: oklch(0.2 0.01 260);
  --muted-foreground: oklch(0.6 0.02 260);

  --accent: oklch(0.75 0.15 55);
  --accent-foreground: oklch(0.12 0.01 260);

  --destructive: oklch(0.55 0.2 25);
  --destructive-foreground: oklch(0.95 0 0);

  --success: oklch(0.7 0.15 145);
  --success-foreground: oklch(0.12 0.01 260);

  --warning: oklch(0.78 0.14 75);
  --warning-foreground: oklch(0.12 0.01 260);

  --imdb: oklch(0.86 0.17 95);

  --border: oklch(0.25 0.01 260);
  --input: oklch(0.18 0.01 260);
  --ring: oklch(0.75 0.15 55);

  --chart-1: oklch(0.488 0.243 264.376);
  --chart-2: oklch(0.696 0.17 162.48);
  --chart-3: oklch(0.769 0.188 70.08);
  --chart-4: oklch(0.627 0.265 303.9);
  --chart-5: oklch(0.645 0.246 16.439);

  --radius: 0.75rem;
}
```

`themeColor` in `app/layout.tsx` is `#0f0f14`, a good fallback for browsers.

### Token usage

| Token | Use |
| --- | --- |
| `background` | page background |
| `card` | cards, panels |
| `primary` | active nav, ratings, primary buttons, focus ring |
| `secondary` | hover surfaces, secondary buttons |
| `muted` | disabled/pill backgrounds, skeleton blocks |
| `muted-foreground` | metadata, labels, secondary copy |
| `success` | On Plex badge, successful status |
| `warning` | warnings/local-build badge |
| `destructive` | Remove/delete/errors |
| `imdb` | IMDb-specific accent (sparingly) |

### Tailwind v4 mapping

```css
@theme inline {
  --color-background: var(--background);
  --color-foreground: var(--foreground);
  --color-card: var(--card);
  --color-card-foreground: var(--card-foreground);
  --color-popover: var(--popover);
  --color-popover-foreground: var(--popover-foreground);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-secondary: var(--secondary);
  --color-secondary-foreground: var(--secondary-foreground);
  --color-muted: var(--muted);
  --color-muted-foreground: var(--muted-foreground);
  --color-accent: var(--accent);
  --color-accent-foreground: var(--accent-foreground);
  --color-destructive: var(--destructive);
  --color-destructive-foreground: var(--destructive-foreground);
  --color-success: var(--success);
  --color-success-foreground: var(--success-foreground);
  --color-warning: var(--warning);
  --color-warning-foreground: var(--warning-foreground);
  --color-imdb: var(--imdb);
  --color-border: var(--border);
  --color-input: var(--input);
  --color-ring: var(--ring);
  --color-chart-1: var(--chart-1);
  --color-chart-2: var(--chart-2);
  --color-chart-3: var(--chart-3);
  --color-chart-4: var(--chart-4);
  --color-chart-5: var(--chart-5);

  --radius-sm: calc(var(--radius) - 4px);
  --radius-md: calc(var(--radius) - 2px);
  --radius-lg: var(--radius);
  --radius-xl: calc(var(--radius) + 4px);

  --breakpoint-xs: 24rem;
  --text-2xs: 0.625rem;
  --text-2xs--line-height: 0.875rem;

  --font-sans: var(--font-geist-sans), ui-sans-serif, system-ui, sans-serif;
  --font-mono: var(--font-geist-mono), ui-monospace, monospace;
}
```

---

## 3. Global CSS

```css
@import "tailwindcss";
@custom-variant dark (&:is(.dark *));

@layer base {
  * {
    @apply border-border outline-ring/50;
  }
  body {
    @apply bg-background text-foreground;
  }
}

@layer components {
  .glass {
    @apply bg-card/70 border border-border/50;
  }

  .glass-card {
    @apply bg-card/60 border border-border/40 shadow-xl shadow-black/20;
  }

  .glass-input {
    @apply bg-input/50 border border-border/30;
  }
}

.no-scrollbar::-webkit-scrollbar {
  display: none;
}
.no-scrollbar {
  -ms-overflow-style: none;
  scrollbar-width: none;
}
```

### Signature utility classes

| Class | Effect |
| --- | --- |
| `.glass` | sticky header / translucent surface |
| `.glass-card` | main panel/card surface |
| `.glass-input` | translucent input surface |
| `.no-scrollbar` | horizontal nav without scrollbar |
| `text-2xs` | 10px status labels, 14px line height |
| `xs:` | 384px breakpoint for dense controls |

---

## 4. Typography

Fonts:

```tsx
const geistSans = Geist({ variable: "--font-geist-sans", subsets: ["latin"] });
const geistMono = Geist_Mono({ variable: "--font-geist-mono", subsets: ["latin"] });
```

Body:

```tsx
<body className={`${geistSans.variable} ${geistMono.variable} font-sans antialiased min-h-screen flex flex-col`}>
```

### Scale

| Role | Classes |
| --- | --- |
| Page title | `text-xl font-bold tracking-tight sm:text-2xl` |
| Auth brand title | `text-2xl font-bold tracking-tight` |
| Section heading | `text-sm font-medium` / `text-base font-semibold` |
| Card title | `text-sm sm:text-base` or `text-base font-semibold` |
| Body | `text-sm` |
| Metadata | `text-xs text-muted-foreground` |
| Dense metadata | `text-2xs uppercase tracking-wider` |
| Code/commit | `font-mono text-2xs` |
| Footer | `text-[10px] text-muted-foreground` |

Rules:

- Use `tracking-tight` on page/brand titles only.
- Use `font-semibold` for card/movie titles, `font-medium` for controls.
- Use `uppercase tracking-wider` for small status pills.
- Avoid large display type; this is a utility app, not a landing page.

---

## 5. Layout system

### Page shells

Search/collection:

```tsx
<main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6">
```

List view constrained:

```tsx
<main className={`mx-auto w-full px-3 py-4 sm:px-4 sm:py-6 ${
  viewMode === "list" ? "max-w-lg" : "max-w-6xl"
}`}>
```

Auth:

```tsx
<div className="min-h-dvh flex items-center justify-center px-4 py-12">
  <div className="w-full max-w-md">…</div>
</div>
```

Admin:

```tsx
<div className="container mx-auto py-6 sm:py-8 px-3 sm:px-4 space-y-4 sm:space-y-6 max-w-6xl">
```

### Header width

```tsx
<div className="mx-auto flex w-full max-w-lg items-center justify-between gap-2 lg:max-w-4xl xl:max-w-6xl">
```

### Grids

- Search results: `grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3`
- Collection grid: `grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3`
- Admin: `grid gap-3 sm:gap-4 lg:grid-cols-3`
- Stats: `grid grid-cols-3 gap-2 sm:gap-3`

### Spacing rhythm

- Page vertical: `py-4 sm:py-6`
- Between sections: `space-y-4 sm:space-y-6`
- Between cards: `gap-3 sm:gap-4`
- Card padding: `p-4`, `p-6`, or `px-6 py-6`
- Compact cards: `p-3 sm:p-4`
- Rounded: `rounded-xl` for cards, `rounded-2xl` for media/search panels

---

## 6. Components

### 6.1 Button

Base:

```tsx
"inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium transition-all disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-4 shrink-0 [&_svg]:shrink-0 outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] cursor-pointer"
```

Variants:

| Variant | Classes |
| --- | --- |
| default | `bg-primary text-primary-foreground hover:bg-primary/90` |
| destructive | `bg-destructive text-white hover:bg-destructive/90` |
| outline | `border bg-background shadow-xs hover:bg-accent hover:text-accent-foreground dark:bg-input/30 dark:border-input dark:hover:bg-input/50` |
| secondary | `bg-secondary text-secondary-foreground hover:bg-secondary/80` |
| ghost | `hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent/50` |
| link | `text-primary underline-offset-4 hover:underline` |

Sizes:

| Size | Classes |
| --- | --- |
| default | `h-9 px-4 py-2 has-[>svg]:px-3` |
| sm | `h-8 rounded-md gap-1.5 px-3 has-[>svg]:px-2.5` |
| lg | `h-10 rounded-md px-6 has-[>svg]:px-4` |
| icon | `size-9` |
| icon-sm | `size-8` |
| icon-lg | `size-10` |

Use `asChild` with `Slot` for links.

### 6.2 Card

```tsx
"bg-card text-card-foreground flex flex-col gap-6 rounded-xl border py-6 shadow-sm"
```

Subcomponents:

- Header: `grid auto-rows-min grid-rows-[auto_auto] items-start gap-2 px-6`
- Title: `leading-none font-semibold`
- Description: `text-muted-foreground text-sm`
- Content: `px-6`
- Footer: `flex items-center px-6`

In practice, admin cards often override to `p-3 sm:p-4` and drop the large gap.

### 6.3 Input

```tsx
"file:text-foreground placeholder:text-muted-foreground selection:bg-primary selection:text-primary-foreground dark:bg-input/30 border-input h-9 w-full min-w-0 rounded-md border bg-transparent px-3 py-1 text-base shadow-xs transition-[color,box-shadow] outline-none md:text-sm"
```

Focus:

```tsx
"focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
```

Search inputs often override:

```tsx
className="flex-1 border-0 bg-transparent text-sm placeholder:text-muted-foreground sm:text-base"
```

### 6.4 Badge

Base:

```tsx
"inline-flex items-center justify-center rounded-md border px-2 py-0.5 text-xs font-medium w-fit whitespace-nowrap shrink-0 gap-1"
```

Variants: default (primary), secondary, destructive, outline.

### 6.5 Dialog

Overlay: `fixed inset-0 z-50 bg-black/50` with fade animation.
Content:

```tsx
"bg-background fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg border p-6 shadow-lg duration-200 sm:max-w-lg"
```

Use `sm:max-w-md` for confirmations.

### 6.6 Dropdown / Select / Switch / Checkbox

- Dropdown: `bg-popover rounded-md border p-1 shadow-md`, items `rounded-sm px-2 py-1.5 text-sm`, focus `bg-accent text-accent-foreground`.
- Select: `rounded-md border bg-transparent px-3 py-2 text-sm`, height `h-9` (default) or `h-8` (sm).
- Switch: `h-[1.15rem] w-8 rounded-full`, checked `bg-primary`, unchecked `bg-input`, thumb `size-4 bg-background`.
- Checkbox: `size-4 rounded-[4px] border`, checked `bg-primary text-primary-foreground`.

### 6.7 Header

```tsx
<header className="glass sticky top-0 z-50 px-2 py-3 sm:px-4">
```

Key details:

- Logo tile: `h-8 w-8 rounded-xl bg-primary` with a `Film` icon in `text-primary-foreground`
- Brand: `text-base font-semibold tracking-tight sm:text-lg`
- Nav links: `rounded-lg px-2 py-2 text-xs font-medium sm:px-3 sm:py-3 sm:text-sm`
- Active: `bg-primary/15 text-primary`
- Inactive: `text-muted-foreground hover:bg-secondary hover:text-foreground`
- Nav labels hidden below `sm`; icons remain
- Horizontal overflow uses `no-scrollbar`
- Header hidden on `/login` and `/register`
- User menu is a dropdown with avatar/initial; admin link only after mount

### 6.8 Search bar

```tsx
<form className="relative">
  <div className="glass-card flex items-center gap-2 rounded-2xl p-2">
    <div className="flex h-10 w-10 items-center justify-center">…</div>
    <Input className="flex-1 border-0 bg-transparent text-base" />
    <Button size="sm" className="h-10 px-4">Search</Button>
  </div>
</form>
```

- Leading icon 20px `text-muted-foreground` or spinner `text-primary`
- Clear button: ghost, icon, `h-8 w-8`
- Search button disabled when empty/loading

### 6.9 Movie/media card

The signature card:

```tsx
<div className="glass-card overflow-hidden rounded-2xl transition-colors hover:border-primary/30">
  <div className="flex gap-4 p-4">
    <div className="relative h-32 w-22 flex-shrink-0 overflow-hidden rounded-xl bg-muted">
      {/* Next/Image fill object-cover, sizes="88px" */}
    </div>
    <div className="flex min-w-0 flex-1 flex-col justify-between">
      <h3 className="truncate text-base font-semibold text-foreground">{title}</h3>
      <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
        {year} {rating} {runtime} {isInPlex && <PlexBadge />}
      </div>
      …
    </div>
  </div>
</div>
```

Details:

- Poster: `h-32 w-22` (88px wide) `rounded-xl bg-muted`
- Rating: `text-primary`, `Star` icon `h-3.5 w-3.5 fill-current`
- On Plex pill: `rounded-full bg-success/15 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-success`
- Genres: `truncate text-xs text-muted-foreground`
- Credit role: `truncate text-xs text-primary/90`
- Actions use `Button size="sm"` / ghost
- Expand/collapse controls use `ChevronUp`/`ChevronDown`

### 6.10 Collection card

Same visual shell as media card. Remove is immediate, no confirmation:

```tsx
<Button
  size="sm"
  variant="ghost"
  className="h-8 gap-1.5 text-destructive hover:bg-destructive/10 hover:text-destructive"
>
  <Trash2 className="h-3.5 w-3.5" />
  <span className="hidden sm:inline">Remove</span>
</Button>
```

### 6.11 Loading / empty states

```tsx
<div className="glass-card rounded-2xl p-6">
  <div className="h-8 w-8 animate-spin rounded-full border-2 border-primary border-t-transparent" />
</div>
<p className="mt-4 text-sm text-muted-foreground">Loading…</p>
```

Empty state:

- `glass-card rounded-2xl p-6`
- Icon `h-10 w-10` muted or primary
- Title `mt-4 text-sm font-medium`
- Description `mt-1 text-sm text-muted-foreground`

Skeletons use `animate-pulse rounded bg-muted/40` (or `/60`).

### 6.12 Footer

```tsx
<footer className="border-t border-border/30 bg-muted/20 py-4 px-4 mt-auto">
  <div className="mx-auto max-w-6xl flex flex-col sm:flex-row items-center justify-between gap-2 text-[10px] text-muted-foreground">
```

Links are `text-primary hover:underline font-medium`; separator dot is
`text-muted-foreground/60`.

### 6.13 Admin panels

- Cards mostly use default Card with `p-3 sm:p-4` content
- Stats numbers: `text-lg sm:text-2xl font-bold text-primary`
- Tiny labels: `text-2xs uppercase font-bold tracking-wider`
- Status panels use tinted backgrounds:
  - `bg-primary/5 border-primary/10`
  - `bg-success/5 border-success/10`
  - `bg-destructive/10 border-destructive/30`
  - `bg-warning/15 text-warning`
- Job rows: `rounded-md border border-border/50 px-2 py-1.5 text-2xs`

---

## 7. Motion

- Controls: `transition-all` or `transition-colors`
- Hover card border: `hover:border-primary/30`
- Page view switch: `transition-all duration-300`
- Spinners: `animate-spin`
- Skeletons: `animate-pulse`
- Dialog: Radix fade/zoom, `duration-200`
- Toasts: Radix slide/fade
- Avoid page-level entrance animations and parallax; keep it fast.

---

## 8. Iconography

Lucide only. Common sizes:

- Nav/header: `h-4 w-4` / `h-5 w-5`
- Buttons: `h-3.5 w-3.5` (compact) or `h-4 w-4`
- Empty state: `h-10 w-10`
- Logo tile: `h-4 w-4 sm:h-5 sm:w-5`

Color: inherit by default; primary for active/rating, success for On Plex,
destructive for remove, muted for metadata.

Always add `aria-hidden="true"` to decorative icons. Icon-only buttons need
`aria-label`.

---

## 9. Accessibility patterns

- Focus: `focus-visible:ring-ring/50 focus-visible:ring-[3px]` plus border ring
- Inputs have labels or `aria-label`
- Loading has `role="status" aria-live="polite"`
- Icon-only controls have `aria-label`
- Decorative icons use `aria-hidden`
- Destructive actions use red `destructive` variant and clear verb labels
- `sr-only` is used for hidden labels and screen-reader-only copy
- Avoid removing outlines; use the ring tokens instead
- Minimum target: `h-8` for compact actions, `h-9`/`h-10` for primary

---

## 10. Content tone

- Sentence case for labels: “Sync Now” is a rare title-case exception
- Buttons: “Search”, “Remove”, “Add”, “Sign in”, “Save”, “Cancel”
- Busy: “Working…”, “Updating…”, “Checking…”
- Empty: short and actionable
- Status: “On Plex”, “Queued”, “Running”, “Succeeded”, “Failed”
- Times: use the shared `formatDateTime` helper
- Do not use exclamation marks in UI copy

---

## 11. Starter recipe

```tsx
// Page shell
<main className="mx-auto w-full max-w-6xl px-3 py-4 sm:px-4 sm:py-6">
  <div className="mb-6">
    <h1 className="text-xl font-bold tracking-tight sm:text-2xl">Page title</h1>
    <p className="mt-1 text-xs text-muted-foreground sm:text-sm">Supporting copy</p>
  </div>

  <div className="grid gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-3">
    <div className="glass-card rounded-2xl p-4">…</div>
  </div>
</main>
```

```tsx
// Primary + ghost actions
<Button size="sm">Save</Button>
<Button size="sm" variant="ghost">Cancel</Button>
<Button size="sm" variant="destructive">Remove</Button>
```

```tsx
// Status pill
<span className="rounded-full bg-success/15 px-2 py-0.5 text-2xs font-bold uppercase tracking-wider text-success">
  On Plex
</span>
```

---

## 12. Do / don’t

**Do**

- Use `glass-card` for content panels and `glass` for the sticky header
- Use `bg-primary/15 text-primary` for active navigation
- Use `text-muted-foreground` for all secondary metadata
- Use `rounded-2xl` for media/search surfaces
- Use `rounded-xl` for cards and logo tiles
- Keep amber for interaction and ratings, green for ownership/success
- Build mobile-first; hide labels before hiding icons

**Don’t**

- Don’t use pure black (`#000`) or pure white (`#fff`) as page/card colors
- Don’t introduce a second accent hue for primary actions
- Don’t use large shadows; the palette is flat/glassy
- Don’t use `text-gray-*`; use semantic `muted-foreground`/`foreground`
- Don’t add rounded-full cards; full pills are only for badges
- Don’t add a light theme without retuning the tokens
- Don’t animate layout on scroll

---

## 13. Files to copy

For a faithful port, copy:

- `app/globals.css`
- `app/layout.tsx`
- `lib/utils.ts`
- `components/ui/{button,card,input,badge,dialog,dropdown-menu,select,switch,checkbox,label,toast,toaster}.tsx`
- `components/{app-header,header,footer,media-card,collection-card,async-state,search-bar,view-toggle,plex-open-button}.tsx`
- `components/admin/*` for the dense admin-panel patterns

Adjust import aliases (`@/`) to the new project.
