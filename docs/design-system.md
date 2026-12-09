# DBober design system

DBober is a dense, keyboard-first tool for people who live in databases. The design system keeps it calm and readable at high information density, in light and dark themes.

All values live in [`apps/web/src/styles/tokens.css`](../apps/web/src/styles/tokens.css). Components use tokens only: no hex colours, pixel spacing or font sizes outside that file (the grid's 26px row height and editor sizes are the documented exceptions).

## Principles

1. **Data first.** Chrome is quiet (neutral surfaces, thin borders) so rows, SQL and results carry the colour.
2. **Never surprise a database.** Anything that writes shows its exact SQL first. Destructive actions use the danger style and say what they do ("Drop", "Empty"), never "OK".
3. **Know where you are.** A connection's colour tag runs along the top bar and the tabs, so a production connection is never mistaken for a local one.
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
| `Modal` | width, description, footer slot | Native `<dialog>`: focus trap, Escape closes |
| `SqlPreviewDialog` | normal, danger | Shows the SQL before anything runs |
| `DataGrid` | read-only, editable; sortable; new/deleted/edited rows | `role="grid"`; arrows, Page Up/Down, Home/End, Enter or F2 to edit, Delete for NULL, Cmd/Ctrl+C |
| `SchemaTree` | connection, database, table/view nodes; loading, error, empty | `role="tree"`; actions in a menu button and on right-click |
| `SqlEditor` | normal, read-only | CodeMirror; Cmd/Ctrl+Enter, Shift+Cmd/Ctrl+Enter, Cmd/Ctrl+/ |
| `CommandPalette` | — | Combobox with `aria-activedescendant` |
| `ConnectionDialog` type picker | MySQL, Azure Storage (radio cards, shown when creating) | Native radios, visually hidden; focus ring on the card |
| `AzurePane` | header for Azure table, container and queue tabs: icon, name, kind badge, account, read-only badge, actions slot | `h2` title |
| `EntityPanel` | existing, new; read-only; changed properties outlined in `--color-edited` | Every input labelled with its property name |
| Blob browser | folders, blobs, drop target while dragging; detail panel with text/JSON/image preview | Rows are buttons; breadcrumb uses `aria-current` |
| Queue view | peeked messages; base64 decoded or as stored; dequeue count ≥ 5 shown as a warning badge | Rows focusable, Enter opens |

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
