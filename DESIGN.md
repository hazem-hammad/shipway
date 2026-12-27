# Shipway design system v4

Register: **product**. A tool people keep open all day to see whether their projects are up and to deploy them. It is calm and exact, and it has a look of its own: it does not share the Ops board's colours, type or menu.

The look comes from the logo: a dot, a dash and an arrow, a release on its way. That motif appears in three places, each of which says something, and nowhere else:

- **the sign-in panel**, the mark at full size, whose lanes move while the form is being sent;
- **`Lane`** (`components/Releases.tsx`), a line of dashes that moves while something deploys;
- **`ReleaseTrack`**, a project's last 30 deployments as bars: colour is the result, height is the time it took.

The tokens live in `web/src/index.css` and the shared parts in `web/src/components/ui.tsx` and `status.tsx`. Use those; do not write a colour, a font size or a radius of your own.

## The rule about status

**A deployment's result and whether the app is up are two different facts, and never share a word, a column or a dot.**

- `DeployStatus` says how the last deployment ended: Queued, Deploying, Succeeded, Failed, Canceled, Rolled back. Its column or card is always called "Last deployment" or "Result".
- `RuntimeStatus` says what the app is doing now: Running, Stopped, Crashed, Not on this server, On the web server (a site with no process of its own, so it has no dot). Its column or card is called "State".
- `RuntimeStatus` reads the optional `runtime` of a project and draws nothing when the server does not send it. Never guess it from a deployment.
- "Down" is stopped or crashed (`isDown`).

## Colour

| Use | Utility | Light | Dark |
|---|---|---|---|
| Page, under the menu | `bg-page` | `#f1f2f8` | `#0e0f17` |
| The sheet, cards, tables | `bg-surface` | `#ffffff` | `#15161f` |
| Table header, folder rows, wells, hover | `bg-surface-2` | `#f6f6fb` | `#1c1d29` |
| Pressed, tracks | `bg-surface-3` | `#eaebf4` | `#272937` |
| Hairlines | `border-line` | `#e3e4ee` | `#292b3a` |
| Control borders | `border-line-strong` | `#c8cad9` | `#444760` |
| Text | `text-ink` | `#191a2c` | `#ebebf4` |
| Secondary text | `text-soft` | `#52556b` | `#b3b5c8` |
| Labels, placeholders | `text-faint` | `#666980` | `#9a9db3` |
| Solid buttons | `bg-primary` | `#3d3bf3` | `#8b89ff` |
| Selected, deploying | `bg-accent-soft text-accent-text` | `#ecebff` / `#322fd6` | `#26254f` / `#b5b4ff` |
| Links | `text-link` | `#322fd6` | `#a9a7ff` |
| The sign-in panel | `bg-brand`, `text-brand-tint` | `#3d3bf3` | `#3230cf` |
| Good, warning, bad | `text-ok`, `text-warn`, `text-danger`, each with a `-tint` background | | |
| Side menu | `text-side-ink(-2/-3)`, `border-side-line`, `bg-side-hover`, `bg-side-on` | | |

Indigo means "you can press this", "this is selected" or "this is deploying now". Green, amber and red mean a state, and always come with a word. Nothing is coloured for decoration. The terminal keeps its own dark colours in both themes.

Dark mode is the `dark` class on `<html>`, kept in `localStorage['shipway.theme']`, and follows the system until the person chooses.

## Type

**Instrument Sans** for the interface, **IBM Plex Mono** for hosts to copy, commits, commands and logs.

| Utility | Size | Use |
|---|---|---|
| `text-3xl` | 26 | page title |
| `text-2xl` | 18 | headline of an empty state |
| `text-xl` | 15 | card and section title |
| `text-base` | 14 | body, controls, names in tables |
| `text-sm` | 13 | table cells, descriptions, field labels |
| `text-xs` | 12 | table headers, second lines |

Titles are semibold. The sentence on Home is 32px and the sign-in title 34px, the only two sizes outside the table. No uppercase labels.

## Shape and space

Corners are 6, 8, 9 and 14px (`rounded-md`, `-lg`, `-xl`, `-2xl`): controls use `-lg`, cards and tables `-2xl`. Only dots, avatars and toggles are round. Cards have a hairline and no shadow; a shadow is for things that float (menus). Gaps between cards are 16px.

## Icons

lucide-react, one line weight (`ICON_STROKE`), 16 to 18px, in the icon colour. A card's title has no icon. Brand marks appear only for a framework or a service.

## The shell

- **Side menu**, 228px, lying on the page colour: name, theme, fold; New project; Home, Projects, Deployments, Databases; a line; Settings, Audit log; what is deploying now, with its `Lane`; the account at the bottom. The open page is white with indigo text. Folded it is 56px of icons with their names as tooltips, remembered in `localStorage['shipway.sidebar']`.
- Under 900px it becomes a top bar and a drawer that closes with Escape, makes the page behind it inert and gives focus back.
- The page itself is one white rounded sheet beside the menu. Content is at most 1360px wide.

## Shared parts

- **Buttons**: `primary` (one per view), `outline`, `secondary`, `danger`. 36px, or 32px (`sm`) in rows and card headers.
- **Tabs**: a line under the open one. `Tabs` changes what a page shows, `TAB_STRIP` with `tabClasses` makes the same strip out of links. It scrolls sideways when it does not fit.
- **Tables**: `TableCard` around `<table className="data-table">`. Header 36px, rows 48px, hairlines, hover. The name is the link. On a phone, columns drop and what they said moves under the name.
- **Cards**: `Card` with `CardHeader` for forms and facts. Never a card inside a card; use a `bg-surface-2` well.
- **Badges**: small rectangles; `neutral`, `ok`, `warn`, `danger`, `accent`.
- **Fields**: label above, hint below, 36px, at most 560px wide.

**Combobox** (searchable dropdown, `Combobox` in `ui.tsx`): used in place of a native `<select>` wherever the list can run long — the New Project branch pickers, above all. Trigger looks exactly like an input (36px, `rounded-lg`, optional leading icon, chevron that flips when open); the panel is our own popover — `rounded-xl`, `--surface`, `--border`, `shadow-lg`, offset 6px — with a `Search` field on top, rows of 36px `rounded-lg` (hover/keyboard-active `--surface-2`, selected in 500 with a `Check` at the right), a scrolling list capped at 256px, and a hairline footer counting matches ("12 of 340 branches"). Filtering ranks prefix matches first; Arrow/Home/End/Enter/Escape all work, and the list closes on an outside click. With `allowCustom`, text matching nothing is offered as its own row ("Use this branch") so a hand-typed value still commits.

**New Project rail — Domain / Deploy summary**: the Domain card leads with the project URL on a `--surface-2` tile (`Lock` glyph, faint `https://` + mono domain, icon-only copy at the right), then the A record as an actual record — a bordered `--surface-2` block headed "DNS RECORD" (section-label) with the Cloudflare badge at its right, and `Type` / `Name` / `Value` as three labelled mono fields rather than one run-on line. The "no record will be created" gate is a `--warn` tinted panel (5% bg, 30% border) carrying its acknowledgment checkbox; after create, the outcome sits below the record as a tinted line with a `Check`/`X`/`Minus`. Deploy summary is icon rows (Domain, Branch, Framework — the framework's own brand mark, Build command, Database) separated by `--border` hairlines, value right-aligned, absences ("none", "not set") in `--text-faint` so configured and unconfigured read apart at a glance.

## Pages

**Home** opens with one sentence, "28 of 30 projects are up", and links to what is down, failed or deploying. Then what needs attention, with the way to it (left out when nothing does); every project as a tile, by folder; the recent deployments. A tile's colour is whether the project is up: plain when it is, danger when it is down, indigo with a `Lane` while it deploys, dashed when it is not on this server.

**Projects** is one table in sections, one per folder, each head with its count and what is wrong inside. A head opens and closes its folder (kept in `localStorage['shipway.folders.closed']`; a search opens them all), and its name leads to the folder's own page (`?folder=<slug>`, `-` for none). That page has Add projects, a list to tick many at once, Rename and Delete; a new folder opens there with the list ready. A row's folder icon moves that one project. State and last deployment are two columns.

**A project** has a header (name, state, address, repository, branch, Open site, Deploy) and eight tabs:

| Tab | Sections |
|---|---|
| Overview | domains with Add domain, last deployment, usage, state, details |
| Deployments | history, and each one's log; previews of pull requests |
| Domains | add, addresses, built-in address |
| Logs | process, logs; terminal |
| Environment | variables |
| Data | databases; backups |
| Automation | deploy scripts, workers, cron jobs |
| Settings | general, deploys, website, mail, delete project |

They come from `web/src/pages/project/sections.tsx`. **To add a section, add one entry to `SECTIONS`**: a path, the tab it belongs to, a name, the types that have no use for it, and what it draws. A second row of links appears by itself when a tab has more than one section. **To add a part to the Overview, add it to `OVERVIEW_PANELS`**. Paths are in emails and bookmarks: add them, never change them. The three project settings sections stay mounted together, so moving between them never loses what was typed.

A preview of a pull request is a project too, but its page has only the Overview, Deployments and Logs tabs and says where its settings are.

**Usage** is three small charts, one measure each and one axis each, all in the primary colour: the value now in ink, its line under it, and what it was at the point the pointer is on. A line breaks where nothing was measured.

**The terminal** runs one command at a time and says so. It is always dark, like the logs.

**Settings** has its sections in a list on the left (above the content on a narrow screen).

**Sign in, invitation** (`AuthShell`): the form on the left, the mark filling the right, a band on top on a phone.

### Domains
**Settings > Domains** (after General): one list card, a row per base domain (mono name, "n projects" under it, badges and text buttons at the right), then an "Add a domain" card. A certificate being made is a neutral "Setting up" badge, a problem is a danger badge with its reason and a Retry under the row.

**Project > Domains**: "Add a domain" is first, then "Addresses" lists every address, the built-in one first. The main one has a "Main" badge and no "Make main" button; a working domain has no status badge, since that is the normal case. Removing asks first, in the row. When DNS has to be made by hand, the server's IP is a copy row inside the failed domain.

**Built-in address** card, under Addresses. One mono "Subdomain" field and, when there is more than one base domain, a "Domain" select, its hint showing the full `<subdomain>.<base-domain>` it resolves to as you type. Because saving it breaks every existing link to the site, the consequences are stated before the button rather than after: while the field is dirty and valid, a tinted `--surface-2` panel lists what saving will do (point the new record at this server and remove the old one, rewrite the domain in the env, break existing links — and that the project's internal name does not change). The button reads "Move project", not "Save". Afterwards the same slot holds the result — a "Moved" badge with the live domain, one line each for what happened to DNS and to the env, and the old record as a `--danger` line if it could not be removed — since two parts of the move are conditional and a card that just went clean would not say which ran. Admin-only: members get the `Lock` read-only notice in place of the button.

### Project notifications
A card in a project's Settings, under Deploys, and not in the instance Settings — notifications are per project. "Recipients": a stack of email inputs, each with a bare `X` remove button, under an "Add email" secondary button; then "Send an email when" with one checkbox per deploy event (failed, succeeded, canceled, rolled back). Save + "Send test email" share the footer row, the test disabled until changes are saved and at least one recipient exists. When instance mail isn't configured, a tinted `--surface-2` note sits above the form saying nothing will actually be sent and pointing at Settings > Mail.

### Audit log
Header + category tabs with counts (a "Clear filters" link right-aligned on that row once anything is filtered) · filter row (search input with `Search` icon, actor select "Anyone", time select "All time") · results as a **timeline grouped by day**: a `SectionLabel` heading per day ("Today", "Yesterday", "Monday, 24 August") above its own card of rows. Row: action icon chip · action sentence · meta chips · 24px actor avatar · clock time (`14:32`, mono, with the full timestamp to the second as its `title`). Relative time is deliberately absent — the day heading carries recency and the clock time carries precision, which is what an audit trail is asked for. Colour is spent on one distinction only: destructive and security-relevant actions (drop, delete, cancel, rollback, failed sign-in) get a `danger`-toned icon chip and a medium-weight sentence; everything else is neutral. Filters live in the query string. Empty: "Nothing recorded yet" unfiltered, "No matching activity" + Clear filters when filtered. Right rail: "Record activity" card with toggle + description + "Keep entries for [90 days ⌄]" + "Older entries are deleted automatically."

## States

Every list has four: loading (a skeleton of its real shape), empty (what it is for, and the button that fills it), nothing matches (with Clear), and an error in words with what to do. An error stays next to the thing that failed.

## Access

Every control is reachable by keyboard and shows the `ring-focus` ring. The current page has `aria-current`. A state is never told by colour alone. Reduced motion stops the lanes and the pulsing dot.

## Motion

150 to 200ms, ease-out, for hover, press and the drawer. A `Lane` and the pulsing dot move while a deployment is in progress, and the sign-in panel while the form is being sent. Nothing else moves.

## Copy

Exact, active, sentence case. Buttons say what they do. No em dashes.

## Not here

No gradient buttons or text, no pill buttons, no side-stripe borders, no glass effects, no coloured icon tiles, and no modals where an inline form or confirmation works.
