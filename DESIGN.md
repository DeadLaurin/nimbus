---
name: Nimbus
description: Self-hosted screenshot and file vault with a quiet evergreen-black, cranberry-red visual system.
colors:
  evergreen-black: "#070C09"
  surface: "#101712"
  surface-raised: "#141D17"
  secondary: "#172119"
  muted: "#1F2B23"
  hairline: "#29362D"
  cream: "#F2EDE3"
  sage: "#9AA69A"
  input: "#0A110C"
  cranberry: "#D45A54"
  cranberry-hover: "#E06A63"
  cranberry-pressed: "#C74F49"
  ink-on-cranberry: "#1A0808"
  evergreen-success: "#7FB892"
  brass-warning: "#D8B56A"
  ember-destructive: "#D9655F"
  focus: "#E07A72"
typography:
  display:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "4.5rem"
    fontWeight: 400
    lineHeight: 1.0
    letterSpacing: "-0.045em"
  headline:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "2.25rem"
    fontWeight: 400
    lineHeight: 1.05
    letterSpacing: "-0.04em"
  title:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "1.125rem"
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: "-0.025em"
  body:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: 1.65
    letterSpacing: "0em"
  label:
    fontFamily: "Geist Variable, ui-sans-serif, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 500
    lineHeight: 1.4
    letterSpacing: "0em"
  mono:
    fontFamily: "Geist Mono Variable, ui-monospace, SFMono-Regular, monospace"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0em"
rounded:
  control: "10px"
  small: "8px"
  card: "16px"
  pill: "999px"
spacing:
  base: "4px"
  control-height: "40px"
  control-height-large: "44px"
  page-gutter: "20px"
  section-gap: "24px"
components:
  button-primary:
    backgroundColor: "{colors.cranberry}"
    textColor: "{colors.ink-on-cranberry}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "0 16px"
  button-primary-hover:
    backgroundColor: "{colors.cranberry-hover}"
    textColor: "{colors.ink-on-cranberry}"
  button-outline:
    backgroundColor: "transparent"
    textColor: "{colors.cream}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "0 16px"
  input:
    backgroundColor: "{colors.input}"
    textColor: "{colors.cream}"
    rounded: "{rounded.control}"
    height: "40px"
    padding: "0 12px"
  surface-card:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.cream}"
    rounded: "{rounded.card}"
    padding: "16px"
  navigation-rail:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.sage}"
    width: "72px"
---

# Design System: Nimbus

## Overview

**Creative North Star: "The Night Archive"**

Nimbus is the place people keep the captures they would rather not hand to a
third party. The visual system borrows from a night archive: a quiet evergreen
black room, matte shelves, warm paper on the desk, and one small cranberry
signal marking the slot that matters.

The interface stays deliberately low-volume. The page is mostly dark field and
unhurried type; the single red action, a hairline, or a brief red rule carries
the energy. Seasonal effects are opt-in theatre layered above the same calm
shell, never a different product.

**Key Characteristics:**
- One neutral evergreen-black ramp for all surfaces and hairlines
- One signature accent: cranberry red, used for the primary action and selected state
- Warm cream text and sage secondary text, never cold gray
- Matte panels and hairlines; no glass blur, colored glows, or hue gradients
- Editorial scale contrast: large light display type against compact 12–14px tool copy

## Colors

The palette is evergreen-black, cream, and a single cranberry signal, with
evergreen and brass reserved for semantic feedback.

### Primary
- **Cranberry Signal** (`#D45A54`): primary buttons, focus ring companion, active navigation icon, and the short rule on sign-in/setup. Hover `#E06A63`; pressed `#C74F49`; text on it is **Ink on Cranberry** (`#1A0808`).
- **Focus Ember** (`#E07A72`): focus borders and ring tint; never a decorative glow.

### Neutral
- **Evergreen Black** (`#070C09`): application background.
- **Shelf Surface** (`#101712`): cards, navigation rail, and form sheets.
- **Raised Surface** (`#141D17`): menus and overlays.
- **Secondary Surface** (`#172119`): table headers, hovered tiles, secondary controls.
- **Muted Surface** (`#1F2B23`): quiet fills and track backgrounds.
- **Hairline** (`#29362D`): borders and dividers.
- **Warm Cream** (`#F2EDE3`): primary text and icons on dark surfaces.
- **Sage** (`#9AA69A`): secondary text, captions, and inactive icons.
- **Input Well** (`#0A110C`): form fields, upload tray wells, and inset backgrounds.

### Semantic
- **Evergreen Success** (`#7FB892`) and **Brass Warning** (`#D8B56A`) carry status only.
- **Ember Destructive** (`#D9655F`) is reserved for destructive actions and errors.

**The One Signal Rule.** Cranberry marks the primary action or the active slot.
Everything else on a screen stays in the evergreen/cream/sage ramp. Never give
individual feature icons their own hue family.

**The No Wash Rule.** Depth comes from surface steps and hairlines. Backgrounds
are flat or a small same-hue vertical tone shift; no radial color washes,
gradient buttons, or colored shadows.

## Typography

**Display, Body, and Label:** Geist Variable, with Geist Mono Variable for
capture indices, file metadata, code, and keys. Geist is chosen for its clear
geometric rhythm and self-hosted reliability; Mono appears only where data
needs alignment or technical reading.

### Hierarchy
- **Display** (400, 72px, 1.0 line-height, -0.045em): sign-in and setup headline only; one phrase, generous surrounding space.
- **Headline** (400, 36px, 1.05 line-height, -0.04em): page titles such as the upload workspace; lowercase or sentence case, no trailing period.
- **Title** (500, 18px, 1.3 line-height, -0.025em): card and dialog titles.
- **Body** (400, 14px, 1.65 line-height): interface copy; secondary paragraphs use Sage. Body measure stays under 65 characters.
- **Label** (500, 12px): field labels, navigation labels, and compact details.
- **Mono** (400, 10–12px): real capture IDs, file names, shortcuts, and version strings, never decorative eyebrows.

**The Quiet Caps Rule.** Sentence case everywhere in product copy. No tracked
uppercase eyebrows, no italic emphasis, and no negative tracking on small text.

## Layout

The authenticated app uses a 72px fixed navigation rail on the left and a fluid
content column capped at 1120px, with 20px gutters on mobile and 32px on desktop.
The rail holds the brand mark, icon navigation, the upload action, and the
account menu. Mobile swaps the rail for a 60px top bar and a fixed bottom tab bar.

Sign-in is one centered 380px window on the open dark field; first-run setup is
an asymmetric split with a light display statement on the left and a single
560px form sheet on the right. The upload workspace is a two-column composition:
a large matte tray on the left and a narrow quick-access ledger on the right.

The spacing rhythm is built on 4px. Controls are 40px tall (44px for primary
form actions), cards use 16–24px padding, and section gaps are 20–24px.

## Elevation & Depth

Depth is tonal and structural. Cards sit one step above the background with a
1px hairline; menus and dialogs use the raised surface plus a soft neutral black
shadow. There are no glowing borders or colored shadows.

**Shadow Vocabulary**
- **Overlay** (`0 24px 60px rgba(0, 0, 0, 0.45)`): dropdown menus, dialogs, and the login window.
- **None** on cards and navigation: separation is handled by `#29362D` hairlines and surface steps.

## Shapes

Controls use a 10px radius; cards and sheets use 16px; small icon tiles use 8–12px;
status badges are pills. Roughly square containers exist only for icon buttons
(40×40 or 44×44). Inner radii follow the outer radius minus padding, never below
4px. Borders are always 1px hairlines at the neutral border token, with primary
tint used only for the active or focused state.

## Components

### Buttons
- **Primary:** solid cranberry `#D45A54`, ink text `#1A0808`, 10px radius, 40px height (44px large), 16px horizontal padding. Hover `#E06A63`, pressed `#C74F49`; focus ring 2px `#E07A72` at 35% alpha. No gradient or glow.
- **Outline:** transparent fill, 1px `#29362D` border, cream text; hover steps to the secondary surface.
- **Ghost / icon:** sage icon and text, secondary surface on hover, square 40px or 32px targets with 10px/8px radius.

### Inputs
Height 40px, 10px radius, `#0A110C` well, 1px `#29362D` border, cream 14px text, sage placeholder. Focus uses a cranberry hairline with a 2px translucent ember ring. Labels sit 6px above in 12px/500 cream with sage hints aligned right.

### Cards and Panels
Matte `#101712` with a 1px `#29362D` border and 16px radius. No backdrop blur. One primary surface per section; avoid cards nested inside cards.

### Navigation
The desktop rail is `#101712` with a right hairline. Items are 44px icon tiles; the active item uses a 15% cranberry tint with a cranberry icon, inactive icons are sage. The upload action is the only solid cranberry tile in the rail. The mobile bottom bar uses a top hairline and a cranberry icon/label for the active tab.

### Sign-in Window
A single 380px matte sheet with 24–32px padding, brand mark and instance name at the top, one 26px display title, two fields, a 44px solid cranberry button, and a hairline footer note. No marketing column.

### Upload Tray
The workspace's main object: a 16px-radius matte panel with an inset 12px dashed well, a 56px icon tile, 15–16px prompt, sage helper line, and a solid cranberry action. Metadata below the well uses 11px sage text with muted line icons.

## Do's and Don'ts

### Do:
- **Do** keep the background evergreen-black (`#070C09`) with surface steps `#101712`, `#141D17`, `#172119`, and hairline `#29362D`.
- **Do** use cranberry (`#D45A54`) for the primary action and active state only.
- **Do** use cream (`#F2EDE3`) for primary text and sage (`#9AA69A`) for secondary text.
- **Do** keep cards matte with hairlines, 16px radius, and no blur.
- **Do** use 40px controls, 10px control radii, and 4px-grid spacing.
- **Do** honor `prefers-reduced-motion` for all experimental effects and provide a still scene.
- **Do** give every bundled effect a CSP nonce; never authorize uploaded scripts.

### Don't:
- **Don't** add gradient buttons, gradient text, radial color washes, glows, or colored shadows.
- **Don't** introduce a second accent hue for icons or feature tiles.
- **Don't** use tracked uppercase labels, emoji icons, or italics for emphasis.
- **Don't** put pale gray text on colored surfaces; use ink or a tinted shade with 4.5:1 contrast.
- **Don't** nest cards or give every section the same card chrome.
- **Don't** add looping decorative motion or hover scaling on cards.
