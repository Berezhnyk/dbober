<script setup lang="ts">
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { yaml } from "@codemirror/lang-yaml";
import { bracketMatching, foldGutter, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { Compartment, EditorState } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers, placeholder } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ModelProblem } from "../lib/api.ts";

/** CodeMirror with YAML highlighting; problems from the server show as lint marks on their lines. */
const props = withDefaults(defineProps<{ modelValue: string; problems?: ModelProblem[]; readonly?: boolean }>(), { problems: () => [], readonly: false });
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
        lineNumbers(),
        foldGutter(),
        lintGutter(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        drawSelection(),
        indentOnInput(),
        bracketMatching(),
        yaml(),
        syntaxHighlighting(highlight),
        theme,
        placeholder("version: 1\nentities:\n  orders:\n    connection: shop\n    table: orders"),
        editable.of([EditorView.editable.of(!props.readonly), EditorState.readOnly.of(props.readonly)]),
        keymap.of([{ key: "Mod-s", preventDefault: true, run: () => (emit("save"), true) }, ...defaultKeymap, ...historyKeymap, indentWithTab]),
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
    if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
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
