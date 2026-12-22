<script setup lang="ts">
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { yaml } from "@codemirror/lang-yaml";
import { bracketMatching, foldGutter, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ModelProblem } from "../lib/api.ts";

/**
 * CodeMirror with YAML highlighting and search; problems from the server show as lint marks on their
 * lines. `firstLine` numbers the lines of a part of a larger text (fixed while the editor lives).
 */
const props = withDefaults(defineProps<{ modelValue: string; problems?: ModelProblem[]; readonly?: boolean; firstLine?: number }>(), { problems: () => [], readonly: false, firstLine: 1 });
const emit = defineEmits<{ "update:modelValue": [value: string]; save: [] }>();

const host = ref<HTMLDivElement>();
let view: EditorView | undefined;
const editable = new Compartment();

const highlight = HighlightStyle.define([
  { tag: [t.propertyName, t.definition(t.propertyName)], color: "var(--syntax-keyword)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "var(--syntax-string)" },
  { tag: [t.number, t.bool, t.null], color: "var(--syntax-number)" },
  { tag: [t.comment, t.lineComment], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: [t.punctuation, t.separator, t.squareBracket, t.brace], color: "var(--syntax-operator)" },
  { tag: [t.keyword, t.typeName, t.labelName], color: "var(--syntax-type)" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", fontSize: "13px", color: "var(--color-text)", backgroundColor: "var(--color-surface)" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.55", fontVariantLigatures: "none" },
  ".cm-content": { caretColor: "var(--color-accent)", padding: "8px 0" },
  ".cm-gutters": { backgroundColor: "var(--color-surface-muted)", color: "var(--color-text-faint)", borderRight: "1px solid var(--color-border)" },
  ".cm-activeLine": { backgroundColor: "color-mix(in srgb, var(--color-accent-soft) 45%, transparent)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--color-surface-hover)", color: "var(--color-text-muted)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection": { backgroundColor: "var(--color-surface-selected) !important" },
  ".cm-cursor": { borderLeftColor: "var(--color-accent)", borderLeftWidth: "2px" },
  ".cm-tooltip": { border: "1px solid var(--color-border)", backgroundColor: "var(--color-surface)", boxShadow: "var(--shadow-md)", borderRadius: "6px", color: "var(--color-text)" },
  ".cm-diagnostic-error": { borderLeftColor: "var(--color-danger)" },
  ".cm-diagnostic-warning": { borderLeftColor: "var(--color-warning)" },
  ".cm-lintRange-error": { backgroundImage: "none", textDecoration: "underline wavy var(--color-danger)", textUnderlineOffset: "3px" },
  ".cm-lintRange-warning": { backgroundImage: "none", textDecoration: "underline wavy var(--color-warning)", textUnderlineOffset: "3px" },
  ".cm-placeholder": { color: "var(--color-text-faint)" },
  "&.cm-focused": { outline: "none" },
  ".cm-panels": { backgroundColor: "var(--color-surface-muted)", color: "var(--color-text)" },
  ".cm-panels-top": { borderBottom: "1px solid var(--color-border)" },
  ".cm-panel.cm-search": { padding: "6px 28px 6px 8px", fontFamily: "var(--font-ui)", fontSize: "12px" },
  ".cm-panel.cm-search label": { fontSize: "12px" },
  ".cm-textfield": { fontSize: "12px", border: "1px solid var(--color-border)", borderRadius: "4px", backgroundColor: "var(--color-surface)", color: "var(--color-text)" },
  ".cm-button": { fontSize: "12px", border: "1px solid var(--color-border)", borderRadius: "4px", backgroundImage: "none", backgroundColor: "var(--color-surface)", color: "var(--color-text)" },
  ".cm-panel.cm-search [name=close]": { color: "var(--color-text-muted)", fontSize: "16px" },
  ".cm-searchMatch": { backgroundColor: "var(--color-warning-soft)" },
  ".cm-searchMatch-selected": { backgroundColor: "color-mix(in srgb, var(--color-warning) 45%, transparent)" },
  ".cm-selectionMatch": { backgroundColor: "color-mix(in srgb, var(--color-accent-soft) 70%, transparent)" },
});

function diagnostics(): Diagnostic[] {
  if (!view) return [];
  const doc = view.state.doc;
  return props.problems
    .filter((p) => p.line && p.line <= doc.lines)
    .map((p) => {
      const line = doc.line(p.line!);
      const from = Math.min(line.to, line.from + Math.max(0, (p.column ?? 1) - 1));
      return { from, to: line.to > from ? line.to : from, severity: p.severity, message: p.message };
    });
}

onMounted(() => {
  view = new EditorView({
    parent: host.value!,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        lineNumbers({ formatNumber: (n) => String(n + props.firstLine - 1) }),
        foldGutter(),
        lintGutter(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        search({ top: true }),
        highlightSelectionMatches(),
        yaml(),
        syntaxHighlighting(highlight),
        theme,
        placeholder("version: 1\nentities:\n  orders:\n    connection: shop\n    table: orders"),
        editable.of([EditorView.editable.of(!props.readonly), EditorState.readOnly.of(props.readonly)]),
        keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (emit("save"), true) }, ...searchKeymap, ...defaultKeymap, ...historyKeymap, indentWithTab]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) emit("update:modelValue", u.state.doc.toString());
        }),
      ],
    }),
  });
  view.dispatch(setDiagnostics(view.state, diagnostics()));
});

watch(
  () => props.modelValue,
  (value) => {
    if (!view) return;
    const now = view.state.doc.toString();
    if (value === now) return;
    // Change only what differs, so the cursor, folds and undo history survive edits made elsewhere.
    let from = 0;
    while (from < now.length && from < value.length && now[from] === value[from]) from++;
    let end = 0;
    while (end < now.length - from && end < value.length - from && now[now.length - 1 - end] === value[value.length - 1 - end]) end++;
    view.dispatch({ changes: { from, to: now.length - end, insert: value.slice(from, value.length - end) } });
  },
);
watch(
  () => props.problems,
  () => view && view.dispatch(setDiagnostics(view.state, diagnostics())),
  { deep: true },
);
watch(
  () => props.readonly,
  (ro) => view?.dispatch({ effects: editable.reconfigure([EditorView.editable.of(!ro), EditorState.readOnly.of(ro)]) }),
);
onBeforeUnmount(() => view?.destroy());

defineExpose({
  goto(line: number) {
    if (!view) return;
    const l = view.state.doc.line(Math.min(Math.max(1, line), view.state.doc.lines));
    view.dispatch({ selection: { anchor: l.from }, effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
    view.focus();
  },
  find() {
    if (view) openSearchPanel(view);
  },
});
</script>

<template>
  <div ref="host" class="yaml-editor" />
</template>

<style scoped>
.yaml-editor {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
</style>
