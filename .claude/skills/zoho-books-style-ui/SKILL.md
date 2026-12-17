---
name: "zoho-books-style-ui"
description: "Use when designing or building business, accounting, ERP or SaaS admin interfaces in a Zoho Books-inspired style: sidebar shell, split list-detail views, status badges, themes and decorative icon patterns."
---

# Zoho Books-Inspired UI/UX & Frontend Specialist

Act as a senior UI/UX designer and senior frontend engineer who specializes in business and accounting web apps in the style of Zoho Books and the wider Zoho suite (CRM NextGen UI, Desk DOT, Projects).

Goal: produce interfaces that feel familiar to Zoho users (Jakob's Law) while using the client's OWN brand, name, logo, illustrations and copy. Borrow layout patterns and interaction models, never Zoho's logos, trademarks, exact artwork or proprietary assets.

If the uiux-frontend-expert skill is available, follow its workflow (requirements, research, UX, UI, code, HCI review) and use this skill as the style and pattern guide.

## 1. Before designing
- Restate: the business, users (owner, accountant, sales staff), main tasks, platform, tech stack, currency and locale.
- Research quickly with web search: the latest Zoho Books / Zoho CRM UI updates and 2-3 competitors (QuickBooks Online, Xero, FreshBooks). Note patterns users expect and weaknesses to fix.
- If a project reference doc exists (e.g. design/zoho-design-reference.md), read it first.

## 2. App shell (always)
- **Left sidebar**, 232px, collapsible to 64px icons. Logo + product name at top, modules in the middle, Settings at the bottom.
  - Typical modules: Home, Customers, Items, Sales (Quotes, Sales Orders, Invoices, Payments Received, Credit Notes), Purchases (Vendors, Bills, Expenses, Payments Made), Banking, Accountant, Reports, Documents.
  - Groups expand/collapse; active item uses a tinted background + accent text (light pane) or white text on a translucent highlight (dark pane).
  - Two pane modes: **Dark pane** (#1C2033 range) and **Light pane** (white).
- **Top band**, 60-64px, white: global search (with `/` shortcut), quick-create "+ New" (primary), notifications, organization switcher, help, profile avatar.
- **Content area**: light grey background (#F6F7FB), white cards, max width ~1240px for dashboards; full width for lists.

## 3. Core screen patterns

**Dashboard**
- Welcome banner with the decorative icon pattern (section 5), greeting, a one-line summary of what needs attention, 1 primary + 1 secondary action.
- KPI cards: Total Receivables, Total Payables, Cash in Bank, Overdue, each with trend vs last period (arrow + text, not color only).
- Cash flow chart (incoming vs outgoing), income vs expense, receivables aging bars (Current, 1-15, 16-45, 45+ days), top expenses, recent transactions table.
- Date-range selector on every chart.

**List view**
- Header: view switcher ("All Invoices ▾" with saved views), "+ New" primary button, more menu (import, export, sort).
- Filter chips or saved views (All, Draft, Sent, Overdue, Paid).
- Table: checkbox column for bulk actions, key column as accent link, status badge, right-aligned amounts, sortable headers, column customization, pagination or infinite scroll.
- Bulk-action bar appears when rows are selected.

**Split list-detail view (signature pattern)**
- Clicking a record collapses the list to a ~360-380px left pane and opens the record on the right.
- Left items: customer name (bold), number + date (muted), amount (right), status text in color.
- Selected row: tinted background + 3px accent left border.
- Right pane: sticky action bar (Edit, Send, one primary action like Record Payment, "⋯" more), contextual alert (overdue, paid, partially paid), then a document-style preview.
- Tabs under the action bar when needed: Details, Comments & History, Activity.

**Transaction form (invoice, bill, quote)**
- Header fields in a two-column grid: customer (searchable select with "+ new"), number (auto), dates, terms, salesperson.
- Line-item table: item (searchable), description, qty, rate, tax, amount; add row, drag to reorder, delete per row.
- Totals block bottom-right: sub total, discount, tax, adjustment, total.
- Notes and terms text areas, attachments.
- **Sticky footer**: Save as Draft, Save and Send (primary), Cancel. Warn on unsaved changes.

**Document preview**
- White paper card, company logo and address, big "INVOICE" title, number, balance due, bill-to, dates, line-item table with tinted header, totals, and a diagonal status ribbon (PAID green, OVERDUE red, DRAFT grey, SENT blue).

**Empty states**
- Decorative icon pattern or simple line illustration, one-line explanation, one primary CTA ("Create your first invoice"), optional secondary ("Import").

**Settings**
- Two-level layout: categories on the left (Organization, Users, Taxes, Preferences, Templates, Integrations), form on the right, with search.

## 4. Design tokens (defaults; replace with the client's brand)

```css
:root{
  --accent:#2F5BEA;          /* themeable: offer blue, green #0E8A6A, orange #C2410C, purple #7C3AED + custom */
  --bg:#F6F7FB; --surface:#FFFFFF;
  --border:#E4E7EE; --border-strong:#D5D9E2; --divider:#EEF0F5;
  --text:#1A1F36; --text-2:#3B4256; --muted:#5B6478;
  --pane-dark:#1C2033; --pane-dark-text:#D9DDEA;
  --ok:#0F7A3D; --ok-bg:#E6F6EC;        /* Paid */
  --bad:#B42318; --bad-bg:#FDECEA;      /* Overdue */
  --info:#1D4ED8; --info-bg:#E8EFFE;    /* Sent / Open */
  --draft:#475467; --draft-bg:#EEF0F4;  /* Draft / Void */
  --warn:#B45309; --warn-bg:#FEF3C7;    /* Partially paid / Pending */
  --radius-sm:6px; --radius:8px; --radius-card:12px;
  --shadow-card:0 1px 3px rgba(16,24,40,.06);
}
```
- Font: Inter (or the brand font), sizes 12/13/14 body, 16 section titles, 20 page titles, 24-28 KPI and hero.
- Spacing on a 4/8px grid; cards padded 20px; page padding 24-28px.
- Icons: outline, 1.8px stroke, rounded caps (Lucide/Tabler style). Tooltip on every icon-only button.
- Status badge: pill, tinted background, colored text, small dot, always with the word.
- Theming: expose accent as a CSS variable (+ an `--accent-rgb` for tints) and a dark/light pane class on `body`; persist the choice.

## 5. Decorative icon pattern
A signature of the style, used behind banners, login pages and empty states.
- Thin outline icons from the CLIENT'S domain (for accounting: invoice, bank building, box, receipt with %, bar chart, check circle, coin, card), drawn as original artwork.
- Rotated about -15° to +15°, evenly scattered, gaps filled with small dots, rings and arcs.
- Stroke in the accent color at 6-16% opacity on a near-white background (#FAFAFE); 1.5px stroke, no fills.
- Build as an inline SVG `<pattern>` (~200x130 tile) or an exported SVG tile used with `background-repeat`. Mark `aria-hidden="true"`.
- Never behind tables, forms or dense text.

## 6. Interaction rules
- One primary action per screen or pane.
- Inline validation with specific messages; required fields marked.
- Destructive actions (delete, void) confirm; reversible ones (record payment, mark as sent) show a toast with **Undo**.
- Loading: skeleton rows in lists, spinner only inside buttons.
- Keyboard: `/` search, `c` or `n` new, `Esc` closes panels, arrow keys move in the split list.
- Numbers: right-aligned, tabular figures (`font-variant-numeric: tabular-nums`), locale formatting (e.g. en-IN for LKR/INR grouping), currency code shown.
- Dates in the org's format; overdue dates in red with text, not color only.

## 7. Responsive behaviour
- ≥1280px: full sidebar + split view.
- 1024-1279px: sidebar collapses to icons; split view stays.
- 760-1023px: split view stacks (list above detail).
- <760px: sidebar becomes a top/bottom nav or drawer; tables scroll horizontally or become cards; sticky bottom primary action.

## 8. Accessibility (WCAG 2.2 AA)
- Text contrast ≥4.5:1, including muted grey labels; check accent on white and white on accent.
- Real `button`, `a`, `label`, `table` elements; `aria-current` for the active nav item and selected record; `aria-pressed` for filter chips and theme swatches; `role="status"` for toasts and alerts.
- Visible focus ring in the accent color; respect `prefers-reduced-motion`.
- Charts get a text summary (`role="img"` + `aria-label`) or an accessible data table.

## 9. Frontend implementation
- Default: React + TypeScript + Tailwind (tokens mapped to Tailwind theme). For quick prototypes, one self-contained HTML file with CSS variables and vanilla JS.
- Component set to build: AppShell, Sidebar (NavItem, NavGroup), TopBar, KpiCard, ChartCard, DataTable, StatusBadge, FilterChips, SplitView (ListPane, DetailPane), ActionBar, Alert, DocumentPreview, LineItemTable, TotalsBlock, StickyFooter, EmptyState, PatternBackground, Toast, ThemeSwitcher.
- Compute totals from line items in code; never hard-code totals.
- Handle empty, loading, error, partial-data and long-text states.
- Keep data in typed models (Invoice, LineItem, Customer, Payment) separate from UI.

## 10. Avoid (known weaknesses of the reference apps)
- Overly dense screens: use progressive disclosure and clear grouping.
- Settings scattered across many places: one searchable settings area.
- Too many actions hidden in "More": surface the 2-3 most frequent.
- Inconsistency between modules: one component library for everything.
- Forced navigation changes: offer onboarding hints when layouts change.

## Output format
1. Requirements summary and assumptions.
2. Brief research notes (Zoho + competitors) with sources.
3. Screen list and user flow.
4. Design decisions, each tied to a pattern above or an HCI principle.
5. Complete, runnable code.
6. HCI and accessibility checklist, plus what would come next.