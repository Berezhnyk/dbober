<script setup lang="ts">
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment } from "@codemirror/commands";
import { MSSQL, MySQL, PostgreSQL, sql, type SQLNamespace } from "@codemirror/lang-sql";
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import {
  drawSelection,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
  rectangularSelection,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { splitStatements, type SqlDialect } from "../../../server/src/sql.ts";

/** CodeMirror 6 with MySQL highlighting and completion from the open database's schema. */
const props = withDefaults(defineProps<{ modelValue: string; schema?: SQLNamespace; defaultTable?: string; readonly?: boolean; minimal?: boolean; dialect?: SqlDialect }>(), {
  readonly: false,
  minimal: false,
});
const emit = defineEmits<{ "update:modelValue": [value: string]; run: [sql: string, mode: "current" | "all"] }>();

const host = ref<HTMLDivElement>();
let view: EditorView | undefined;
const language = new Compartment();
const editable = new Compartment();

const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.modifier], color: "var(--syntax-keyword)", fontWeight: "600" },
  { tag: [t.string, t.special(t.string)], color: "var(--syntax-string)" },
  { tag: [t.number, t.bool, t.null], color: "var(--syntax-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment], color: "var(--syntax-comment)", fontStyle: "italic" },
  { tag: [t.operator, t.punctuation], color: "var(--syntax-operator)" },
  { tag: [t.typeName, t.standard(t.name)], color: "var(--syntax-type)" },
  { tag: [t.special(t.name), t.quote], color: "var(--color-text)" },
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
  ".cm-matchingBracket": { backgroundColor: "var(--color-accent-soft)", outline: "1px solid var(--color-accent)" },
  ".cm-tooltip": { border: "1px solid var(--color-border)", backgroundColor: "var(--color-surface)", boxShadow: "var(--shadow-md)", borderRadius: "6px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-mono)", fontSize: "12px", maxHeight: "16em" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 8px", lineHeight: "1.6" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--color-accent)", color: "var(--color-on-accent)" },
  ".cm-completionDetail": { marginLeft: "12px", fontStyle: "normal", opacity: "0.65" },
  ".cm-completionMatchedText": { textDecoration: "none", fontWeight: "700" },
  ".cm-placeholder": { color: "var(--color-text-faint)" },
  "&.cm-focused": { outline: "none" },
});

function sqlLanguage() {
  // DuckDB (Delta Lake) is closest to PostgreSQL: double-quoted identifiers, no backticks.
  return sql({ dialect: props.dialect === "duckdb" ? PostgreSQL : props.dialect === "tsql" ? MSSQL : MySQL, schema: props.schema, defaultTable: props.defaultTable, upperCaseKeywords: true });
}

/** The selection, or the statement under the cursor. */
function currentText(): string {
  if (!view) return "";
  const { from, to } = view.state.selection.main;
  if (from !== to) return view.state.sliceDoc(from, to);
  const doc = view.state.doc.toString();
  const statements = splitStatements(doc, props.dialect);
  for (let i = 0; i < statements.length; i++) {
    const s = statements[i]!;
    const end = (statements[i + 1]?.offset ?? doc.length + 1) - 1;
    if (from <= Math.max(end, s.offset + s.sql.length)) return s.sql;
  }
  return statements[statements.length - 1]?.sql ?? doc;
}

function allText(): string {
  return view?.state.doc.toString() ?? "";
}

onMounted(() => {
  view = new EditorView({
    parent: host.value!,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        props.minimal ? [] : [lineNumbers(), highlightActiveLineGutter(), highlightActiveLine()],
        history(),
        drawSelection(),
        rectangularSelection(),
        indentOnInput(),
        bracketMatching(),
        closeBrackets(),
        autocompletion({ activateOnTyping: true, icons: false }),
        syntaxHighlighting(highlight),
        language.of(sqlLanguage()),
        editable.of([EditorView.editable.of(!props.readonly), EditorState.readOnly.of(props.readonly)]),
        placeholder("SELECT * FROM … — Cmd/Ctrl+Enter runs the statement under the cursor"),
        theme,
        EditorView.lineWrapping,
        Prec.highest(
          keymap.of([
            { key: "Mod-Enter", run: () => (emit("run", currentText(), "current"), true) },
            { key: "Shift-Mod-Enter", run: () => (emit("run", allText(), "all"), true) },
            { key: "Mod-/", run: toggleComment },
          ]),
        ),
        keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...completionKeymap, indentWithTab]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) emit("update:modelValue", update.state.doc.toString());
        }),
      ],
    }),
  });
});

watch(
  () => props.modelValue,
  (value) => {
    if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  },
);
watch(
  () => [props.schema, props.defaultTable, props.dialect],
  () => view?.dispatch({ effects: language.reconfigure(sqlLanguage()) }),
);
watch(
  () => props.readonly,
  (ro) => view?.dispatch({ effects: editable.reconfigure([EditorView.editable.of(!ro), EditorState.readOnly.of(ro)]) }),
);

onBeforeUnmount(() => view?.destroy());

defineExpose({
  currentText,
  allText,
  focus: () => view?.focus(),
  insert(text: string) {
    if (!view) return;
    const { from, to } = view.state.selection.main;
    view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
    view.focus();
  },
});
</script>

<template>
  <div ref="host" class="sql-editor" />
</template>

<style scoped>
.sql-editor {
  height: 100%;
  min-height: 0;
  overflow: hidden;
}
</style>
