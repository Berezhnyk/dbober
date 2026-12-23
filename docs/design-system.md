# DBober design system

DBober is a dense, keyboard-first tool for people who live in databases. The design system keeps it calm and readable at high information density, in light and dark themes.

All values live in [`apps/web/src/styles/tokens.css`](../apps/web/src/styles/tokens.css). Components use tokens only: no hex colours, pixel spacing or font sizes outside that file (the grid's 26px row height and editor sizes are the documented exceptions).

## Principles

1. **Data first.** Chrome is quiet (neutral surfaces, thin borders) so rows, SQL and results carry the colour.
2. **Never surprise a database.** Anything that writes shows its exact SQL first. Destructive actions use the danger style and say what they do ("Drop", "Empty"), never "OK".
3. **Know where you are.** A connection's colour runs along the top bar and the tabs, so a production connection is never mistaken for a local one.
4. **Keyboard first.** Every action has a visible control, and the frequent ones have shortcuts.

## Tokens

| Group | Tokens | Notes |
| --- | --- | --- |
| Type | `--font-ui`, `--font-mono`, `--text-xs` 11 … `--text-xl` 18 | 13px body; data and SQL in mono with ligatures off (so `<=>` reads as typed) |
| Space | `--space-1` 4 … `--space-6` 32 | 4px grid |
| Size | `--row-height` 28, `--control-height` 30, `--control-height-sm` 24 | Dense rows and controls |
| Shape | `--radius-sm` 4, `--radius-md` 6, `--radius-lg` 10 | Controls md, dialogs lg |
| Surfaces | `--color-canvas`, `--color-surface`, `-muted`, `-sunken`, `-hover`, `-selected` | Three levels of depth, no gradients |
| Text | `--color-text`, `-muted`, `-faint` | All meet WCAG AA (4.5:1) on surface and muted surface in both themes |
| Accent | `--color-accent`, `-hover`, `-soft`, `--color-on-accent`, `--color-focus` | One accent (indigo); focus rings use it |
| Semantic | `--color-success`, `-warning`, `-danger`, `-info` with `-soft` | Soft variants for notices and badges |
| Data | `--color-null`, `--color-number`, `--color-key`, `--color-edited`, `--color-new-row`, `--color-deleted-row` | NULL is italic and muted; numbers right-aligned in tabular figures |
| Tags | `--tag-green`, `-blue`, `-violet`, `-amber`, `-red` | Set through `data-color` on any element, read as `--tag` |
| Charts | `--chart-1` … `--chart-8` | Categorical series in fixed order (blue, orange, aqua, yellow, magenta, green, violet, red), stepped separately for dark. Checked for colour-blind separation (adjacent CVD ΔE ≥ 10) against both surfaces; slots 2–5 sit under 3:1 on white, so every chart has a table view |
| Syntax | `--syntax-keyword`, `-string`, `-number`, `-comment`, `-operator`, `-type` | Shared by CodeMirror's highlight style |
| Motion | `--duration-fast` 100ms, `--duration-base` 160ms, `--ease` | Turned off under `prefers-reduced-motion` |

Dark theme overrides the colour tokens under `:root[data-theme="dark"]`. "System" follows `prefers-color-scheme`.

The klymbak assistant panel is themed by mapping its `--kl-*` variables onto these tokens (see `AiPanel.vue`), so it follows the theme and accent.

## Components

Shared classes live in [`base.css`](../apps/web/src/styles/base.css); larger pieces are Vue components.

| Component | Variants and states | Accessibility |
| --- | --- | --- |
| `.btn` | default, `--primary`, `--danger`, `--danger-solid`, `--ghost`; `--sm`, `--icon`; hover, disabled, focus-visible | Icon-only buttons carry `aria-label` |
| `.input`, `.select`, `.textarea` | `--sm`; focus ring; `aria-invalid` | Every field has a visible or `sr-only` label |
| `.badge` | neutral, `--accent`, `--warning`, `--danger`, `--success` | Text, never colour alone |
| `.tag-dot` + `data-color` | six tags | Paired with the connection name |
| `.notice` | info, `--success`, `--warning`, `--danger` | `role="alert"` for errors, `status` otherwise |
| `Modal` | width, height, description, title and footer slots | Native `<dialog>`: focus trap, Escape closes |
| `SqlPreviewDialog` | normal, danger | Shows the SQL before anything runs |
| `DataGrid` | read-only, editable; sortable; new/deleted/edited rows | `role="grid"`; arrows, Page Up/Down, Home/End, Enter or F2 to edit, Delete for NULL, Cmd/Ctrl+C |
| `SchemaTree` | connection, database, table/view nodes; loading, error, empty | `role="tree"`; actions in a menu button and on right-click |
| `SqlEditor` | normal, read-only | CodeMirror; Cmd/Ctrl+Enter, Shift+Cmd/Ctrl+Enter, Cmd/Ctrl+/ |
| `LogsDialog` | filter by kind; rows that unfold; empty, loading, error | Rows are native `<details>`; the kind is text, not only colour |
| `CommandPalette` | — | Combobox with `aria-activedescendant` |
| `ConnectionTypePicker` | all types by group; search; address recognised, not recognised; no match | Types are buttons; what a pasted address means is announced; Enter takes it, or the first match |
| `ConnectionDialog` | new, edit; one section each for where it is, sign in, and in DBober; test passed, failed | Fixed size, so it doesn't jump between types; colours are native radios with names; the result is announced |
| `ConnectionFields` | text, secret, number, select, checkbox, text area, note, fold | Drawn from the type's definition; a fold says its current value while closed, and never holds a required field |
| `McpDialog` | off, on; port taken (danger notice); data changes allowed (warning notice); token just made (success notice) or hidden; setup per client | Permissions are native checkboxes in a `fieldset`; the setup text is focusable and has a Copy button |
| `AzurePane` | header for Azure table, container and queue tabs: icon, name, kind badge, account, read-only badge, actions slot | `h2` title |
| `ODataInput` | one-line CodeMirror; suggestions for properties, operators and values; mistakes underlined, the first one spelled out in a strip below with **Fix it** | Enter runs, or picks the highlighted suggestion; Tab picks one too, otherwise it moves on |
| `AzureFilterRows` | conditions as property, operator in plain words, value (text, number, date picker in UTC, true/false); joined by and/or; notice when the text is too nested for rows | Every control has an `aria-label`; wrong values use `aria-invalid` and a text hint |
| `AzureFilterHistory` | clock button with a menu of the filters used on the table, newest first; each can be removed, or all cleared; empty state | Focus moves to the first filter; arrows move, Escape closes and returns to the button |
| `EntityPanel` | existing, new; read-only; changed properties outlined in `--color-edited` | Every input labelled with its property name |
| Blob browser | folders, blobs, drop target while dragging; detail panel with text/JSON/image preview | Rows are buttons; breadcrumb uses `aria-current` |
| `.segmented` | items with `aria-selected` (tabs) or `aria-pressed` (toggles) | Sidebar switch, project sections, widget type |
| `ProjectList` | project, sections (model, knowledge with a drafts badge, conversations, reports), reports; empty state | `role="tree"`; menu button and right-click |
| `ModelEditor` | editor; problems list; version side panel with Changes (line diff) or YAML | Problems are buttons that jump to their line; lint marks on lines |
| `ConceptsEditor` | graph of concepts (Vue Flow, dagre top-to-bottom), node with label, entities (table or cloud icon), synonyms and error/warning badges; relation edges labelled name · cardinality; empty state with Draft; side panel with the concept list or a `ConceptPanel` | Nodes and edges are keyboard focusable; Delete removes the selected concept; positions kept per browser |
| `ConceptPanel` | form for one concept: name, label, description, synonyms, represented by, relations, attributes, hierarchies, value meanings, units; problems under their section | Every row field has an `aria-label`; edits are written to the YAML after 350 ms |
| `KnowledgeView` | list with search, status, kind tabs, concept and tag filters; drafts inbox (warning edge) at the top; rows with kind, pin, excerpt or search snippet (`<mark>`), concept and tag chips; empty state that explains the kinds | Rows are buttons; kind tabs use `aria-selected`; one column under 900px |
| `KnowledgeItemPanel` | new, approved, draft (warning notice, Approve), archived (Restore); kind radios as pills; Markdown write/preview; rule check fields; `QueryForm` for verified queries; concept/entity chips (`aria-pressed`); used by; history | Kind radios are native and visually hidden with a focus ring on the pill |
| `QueryForm` | SQL editor for MySQL; Azure table query fields; preview rows, entities read, partial | Shared by `WidgetEditor` and verified queries |
| `ReportView` | view, edit (dashed widgets, parameters editor), old version (warning notice); in a tab or standalone (the page scrolls itself, since body does not); exporting (button shows a spinner while `.report--pdf` lays it out at 980px) | Filters are labelled fields; print styles and the PDF leave out controls |
| `ReportWidget` | KPI (delta in success/danger soft, arrow + percent), chart (with table toggle), table (paged), text; loading skeleton, error; a partial note in `--color-warning` with an alert icon when an Azure scan stopped at its limit; **Verified** pill (success soft) when it uses a verified query as is; the items it is based on in a faint line, caveats in `--color-warning` with an alert icon | `section` labelled by title; chart has `role="img"` and a data table view |
| `WidgetEditor` | verified query picker and "based on" checkboxes; SQL editor for MySQL connections; for Azure Storage, table (with the account's tables), OData filter, group by, measure rows (name, agg, property) and order by/limit; preview shows rows, entities read and a partial warning | Each measure field has an `aria-label`; time buckets are listed in the group-by field's title |
| Queue view | peeked messages; base64 decoded or as stored; dequeue count ≥ 5 shown as a warning badge | Rows focusable, Enter opens |

## Charts

Report charts use ECharts, styled from the tokens: series take `--chart-*` in order and keep their colour when filters change; one value axis (never two); 2px lines with 8px markers when there are 24 points or fewer; bars with 4px rounded data ends and a surface gap between stacked segments; recessive grid lines in `--color-border`; a legend whenever there are two or more series; tooltips on hover (crosshair on line and area). Long data folds into "Other" past eight series. Numbers use the widget's format with compact axis labels ($12K).

## Patterns

- **Writes:** form or grid edit → "Review" → SQL preview dialog → run. Errors stay in the dialog. Azure entity changes use the same dialog with the exact operation (INSERT, MERGE INTO, REPLACE, DELETE and the typed properties) in place of SQL; deleting blobs, queues and containers asks for confirmation and names what goes.
- **Empty states** say what to do next and offer the button for it.
- **Errors** quote MySQL's message verbatim (in mono) and offer "Fix with AI" where it helps.
- **Read-only connections** hide write controls and show a lock badge; the server enforces it anyway.

## Shortcuts

| Keys | Action |
| --- | --- |
| Cmd/Ctrl+K | Command palette: jump to a table or run a command |
| Cmd/Ctrl+Enter | Run the selection or the statement under the cursor |
| Shift+Cmd/Ctrl+Enter | Run the whole editor |
| Cmd/Ctrl+Alt+N | New query tab |
| Cmd/Ctrl+I | Show or hide the assistant |
