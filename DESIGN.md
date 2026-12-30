# Shipway design system v5

Register: **product**. A tool people keep open all day to see whether their projects are up and to deploy them. It is soft and airy: white rounded cards float on a light grey page, with room around everything. It has a look of its own and does not share the Ops board's colours, type or menu.

Three things carry the look:

- **black marks where you are**: the open page in the menu and the open tab are black pills (white in dark);
- **blue is for what is going out**: the main button, what is deploying, and the one solid blue card on Home;
- **bars tell the history**: a project's last deployments, a day's deployments. Grey or light blue went well, red failed, a taller bar took longer (or was a busier day).

`Lane` (`components/Releases.tsx`), a line of dashes ending in the logo's arrow, moves while something deploys and never otherwise.

The tokens live in `web/src/index.css` and the shared parts in `web/src/components/ui.tsx`, `status.tsx` and `ProjectCard.tsx`. Use those; do not write a colour, a font size or a radius of your own.

## The rule about status

**A deployment's result and whether the app is up are two different facts, and never share a word, a column or a dot.**

- `DeployStatus` says how the last deployment ended: Queued, Deploying, Succeeded, Failed, Canceled, Rolled back. Its column or card is always called "Last deployment" or "Result".
- `RuntimeStatus` says what the app is doing now: Running, Stopped, Crashed, Not on this server, On the web server (a site with no process of its own, so it has no dot). Its column or card is called "State".
- `RuntimeStatus` reads the optional `runtime` of a project and draws nothing when the server does not send it. Never guess it from a deployment.
- "Down" is stopped or crashed (`isDown`).

## Colour

| Use | Utility | Light | Dark |
|---|---|---|---|
| Page | `bg-page` | `#f3f4f7` | `#0d0f13` |
| Cards, tables, the menu | `bg-surface shadow-card` | `#ffffff` | `#171a20` |
| Fields, wells, hover | `bg-surface-2` | `#f5f6f9` | `#1e222a` |
| Pressed, tracks, letter squares | `bg-surface-3` | `#ebeef3` | `#2a2f39` |
| Hairlines | `border-line` | `#e8ebf0` | `#282d37` |
| Control borders | `border-line-strong` | `#d3d8e1` | `#414856` |
| Text, and where you are (`bg-ink text-page`) | `text-ink` | `#15171c` | `#f0f2f6` |
| Secondary text | `text-soft` | `#5d6370` | `#b0b6c3` |
| Labels, placeholders | `text-faint` | `#6b717e` | `#979eac` |
| Main buttons | `bg-primary` | `#1b62f5` | `#2f6ff5` |
| Selected, deploying | `bg-accent-soft text-accent-text` | `#e4edff` / `#1552cf` | `#1b2c52` / `#9dbfff` |
| Links | `text-link` | `#1552cf` | `#8fb5ff` |
| The blue card | `bg-brand text-white`, `text-brand-tint` | `#1b62f5` | `#1f5fe6` |
| Bars | `bg-bar`, `bg-bar-bad`, `bg-bar-day` | | |
| Good, warning, bad | `text-ok`, `text-warn`, `text-danger`, each with a `-tint` background | | |

Green, amber and red mean a state, and always come with a word. A field that stands on the page and not in a card is white (`bg-surface!`). The terminal keeps its own dark colours in both themes.

Dark mode is the `dark` class on `<html>`, kept in `localStorage['shipway.theme']`, and follows the system until the person chooses.

## Type

**Outfit** for the interface, **IBM Plex Mono** for hosts to copy, branches, commits, commands and logs.

| Utility | Size | Use |
|---|---|---|
| `text-3xl` | 32 | page title |
| `text-2xl` | 20 | the blue card, headline of an empty state |
| `text-xl` | 17 | card and section title |
| `text-lg` | 16 | the line under a page title |
| `text-base` | 15 | body, controls, names |
| `text-sm` | 13.5 | table cells, descriptions, field labels |
| `text-xs` | 12.5 | table headers, badges |

Titles are semibold, buttons and tabs medium. The sign-in title is 30px, the only size outside the table. No uppercase labels.

## Shape and space

Cards and tables have 22px corners (`rounded-2xl`) and `shadow-card`, no border. Fields and menu rows have 14px (`rounded-xl`), small things 8 to 11px. Buttons, tabs, badges and toggles are full pills. `shadow-lg` is for what floats over the page (menus, the sign-in card). Gaps between cards are 18px.

## Icons

lucide-react, one line weight (`ICON_STROKE`), 16 to 18px, in the icon colour. A card's title has no icon. Brand marks appear only for a framework or a service.

## The shell

- **Side menu**, a white card of 248px that floats 14px from the edges: name, theme, fold; Home, Projects, Deployments, Databases, Settings, Audit log; what is deploying now, with its `Lane` (not on Home, which has a card for it); New project; the account. The open page is a black pill. Folded it is 68px of icons with their names as tooltips, remembered in `localStorage['shipway.sidebar']`.
- Under 900px it becomes a top bar and a drawer that closes with Escape, makes the page behind it inert and gives focus back.
- The page lies on the grey, at most 1400px wide.

## Shared parts

- **Buttons**: `primary` (one per view), `outline`, `secondary`, `danger`, and `dark` for the one button of a page of its own (signing in). 40px, or 32px (`sm`) in rows and card headers.
- **Tabs**: a white strip, the open one a black pill. `Tabs` changes what a page shows, `TAB_STRIP` with `tabClasses` makes the same strip out of links. It scrolls sideways when it does not fit.
- **Tables**: `TableCard` around `<table className="data-table">`. Header 46px, rows 58px, hairlines, hover. The name is the link. On a phone, columns drop and what they said moves under the name.
- **Cards**: `Card` with `CardHeader` for forms and facts. Never a card inside a card; use a `bg-surface-2` well.
- **Project card** (`ProjectCard`): first letter, name, address, state pill, its last 20 deployments as bars, branch, when the last one was. All of it opens the project. **Folder card** (`FolderCard`): the folder and up to five of its projects, those that need someone first. Both are laid out with `CARD_GRID`.
- **Badges**: small pills; `neutral`, `ok`, `warn`, `danger`, `accent`.
- **Fields**: label above, hint below, 40px, at most 560px wide.

**Combobox** (searchable dropdown, `Combobox` in `ui.tsx`): used in place of a native `<select>` wherever the list can run long — the New Project branch pickers, above all. Trigger looks exactly like an input (36px, `rounded-lg`, optional leading icon, chevron that flips when open); the panel is our own popover — `rounded-xl`, `--surface`, `--border`, `shadow-lg`, offset 6px — with a `Search` field on top, rows of 36px `rounded-lg` (hover/keyboard-active `--surface-2`, selected in 500 with a `Check` at the right), a scrolling list capped at 256px, and a hairline footer counting matches ("12 of 340 branches"). Filtering ranks prefix matches first; Arrow/Home/End/Enter/Escape all work, and the list closes on an outside click. With `allowCustom`, text matching nothing is offered as its own row ("Use this branch") so a hand-typed value still commits.

**New Project rail — Domain / Deploy summary**: the Domain card leads with the project URL on a `--surface-2` tile (`Lock` glyph, faint `https://` + mono domain, icon-only copy at the right), then the A record as an actual record — a bordered `--surface-2` block headed "DNS RECORD" (section-label) with the Cloudflare badge at its right, and `Type` / `Name` / `Value` as three labelled mono fields rather than one run-on line. The "no record will be created" gate is a `--warn` tinted panel (5% bg, 30% border) carrying its acknowledgment checkbox; after create, the outcome sits below the record as a tinted line with a `Check`/`X`/`Minus`. Deploy summary is icon rows (Domain, Branch, Framework — the framework's own brand mark, Build command, Database) separated by `--border` hairlines, value right-aligned, absences ("none", "not set") in `--text-faint` so configured and unconfigured read apart at a glance.

## Pages

**Home** greets by name and says how many projects are up, with links to what is down or failed. Then the last 30 days, a bar a day (point at one for its numbers), beside the blue card: what is going out now with its `Lane` and time, or else the last thing that went out. Then project cards: "Need a look" (down or failed, left out when there are none) and "Latest". The bars come from `GET /api/deployments/history`.

**Projects** opens as cards: a card per folder with its projects inside, then the projects in no folder. A search or a filter shows the matching projects as cards. The switch at the right turns it into one table in sections, for comparing and sorting many (kept in `localStorage['shipway.projects.layout']`; its folders open and close, kept in `localStorage['shipway.folders.closed']`). A folder's name leads to its own page (`?folder=<slug>`, `-` for none), which has Add projects, a list to tick many at once, Rename and Delete; a new folder opens there with the list ready. The folder icon on a card or a row moves that one project.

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

**The terminal** runs one command at a time and says so. It is always dark, like the logs, and opens with the page. The line to type on is the last line inside the screen, with the rest of the best suggestion in grey behind it and the others in the strip below, which holds the keys when there are none. Each command ends with how it ended and how long it took, then "Run again" and "Copy". A command that destroys something is asked about in place of the line, naming the project, with the focus on Cancel. Colours a command prints use the `term-*` tokens and are always drawn as text. Ready-made commands are a card below; picking one puts it on the line and never runs it. When it is off, an admin gets the explanation and a button that says what turning it on allows.

**Settings** has its sections in a list on the left (above the content on a narrow screen).

**Sign in, invitation** (`AuthShell`): one white card in the middle of the page, with a soft blue light rising behind it.

### Domains
**Settings > Domains** (after General): one list card, a row per base domain (mono name, "n projects" under it, badges and text buttons at the right), then an "Add a domain" card. A certificate being made is a neutral "Setting up" badge, a problem is a danger badge with its reason and a Retry under the row.

**Project > Domains**: "Add a domain" is first, then "Addresses" lists every address, the built-in one first. The main one has a "Main" badge and no "Make main" button; a working domain has no status badge, since that is the normal case. Removing asks first, in the row. When DNS has to be made by hand, the server's IP is a copy row inside the failed domain.

**Built-in address** card, under Addresses. One mono "Subdomain" field and, when there is more than one base domain, a "Domain" select, its hint showing the full `<subdomain>.<base-domain>` it resolves to as you type. Because saving it breaks every existing link to the site, the consequences are stated before the button rather than after: while the field is dirty and valid, a tinted `--surface-2` panel lists what saving will do (point the new record at this server and remove the old one, rewrite the domain in the env, break existing links — and that the project's internal name does not change). The button reads "Move project", not "Save". Afterwards the same slot holds the result — a "Moved" badge with the live domain, one line each for what happened to DNS and to the env, and the old record as a `--danger` line if it could not be removed — since two parts of the move are conditional and a card that just went clean would not say which ran. Admin-only: members get the `Lock` read-only notice in place of the button.

An address with a dot can need a certificate first: the panel says so as its first line. While the project waits, the result slot holds a "Setting up" badge with the new address, what is happening, and the address it is still at. A failure is a danger badge "Not moved", its reason, "Retry" and "Cancel the move". When it arrives, the usual result takes the slot by itself.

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
