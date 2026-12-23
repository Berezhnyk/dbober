<script setup lang="ts">
import { acceptCompletion, autocompletion, completionKeymap, startCompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { setDiagnostics } from "@codemirror/lint";
import { EditorState, Prec, RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, keymap, placeholder as placeholderText, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { suggest, tokenize, type FilterProblem, type FilterProperty } from "../lib/odata.ts";

/**
 * One line of OData for Azure Tables: suggests properties, operators (with what they mean) and
 * values, and underlines mistakes. Enter runs it, unless it is picking a suggestion.
 */
const props = withDefaults(defineProps<{ modelValue: string; known: FilterProperty[]; problems?: FilterProblem[]; label: string; placeholder?: string }>(), { problems: () => [], placeholder: "" });
const emit = defineEmits<{ "update:modelValue": [value: string]; run: [] }>();

const host = ref<HTMLDivElement>();
let view: EditorView | undefined;

function complete(ctx: CompletionContext): CompletionResult | null {
  const found = suggest(ctx.state.doc.toString(), ctx.pos, props.known);
  // After a finished condition and a space, Enter should run the filter, not add "and".
  if (!found || (!ctx.explicit && found.from === ctx.pos && found.options[0]!.kind === "join")) return null;
  return {
    from: found.from,
    // suggest() has already matched and ordered them.
    filter: false,
    options: found.options.map((o) => ({
      label: o.label,
      detail: o.detail,
      apply(v: EditorView) {
        // Don't double the space when the next word already has one.
        const insert = /^\s/.test(v.state.sliceDoc(found.to, found.to + 1)) ? o.insert.trimEnd() : o.insert;
        v.dispatch({ changes: { from: found.from, to: Math.max(found.to, v.state.selection.main.head), insert }, selection: { anchor: found.from + insert.length }, userEvent: "input.complete" });
        if (insert.endsWith(" ") || insert.endsWith("(")) setTimeout(() => view && startCompletion(view));
      },
    })),
  };
}

const MARKS = {
  operator: Decoration.mark({ class: "od-operator" }),
  string: Decoration.mark({ class: "od-string" }),
  number: Decoration.mark({ class: "od-number" }),
};
const colours = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(v: EditorView) {
      this.decorations = this.build(v);
    }
    update(u: ViewUpdate) {
      if (u.docChanged) this.decorations = this.build(u.view);
    }
    build(v: EditorView) {
      const b = new RangeSetBuilder<Decoration>();
      for (const t of tokenize(v.state.doc.toString())) {
        const mark = t.kind === "string" ? MARKS.string : t.kind === "number" || /^(true|false)$/.test(t.text) ? MARKS.number : /^(and|or|not|eq|ne|gt|ge|lt|le)$/.test(t.text) ? MARKS.operator : null;
        if (mark) b.add(t.from, t.to, mark);
      }
      return b.finish();
    }
  },
  { decorations: (p) => p.decorations },
);

const theme = EditorView.theme({
  "&": { fontSize: "var(--text-sm)", color: "var(--color-text)", backgroundColor: "transparent", width: "100%" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "20px", fontVariantLigatures: "none", overflowX: "auto", scrollbarWidth: "none" },
  ".cm-content": { caretColor: "var(--color-accent)", padding: "1px 0" },
  ".cm-line": { padding: "0 var(--space-2)" },
  ".cm-placeholder": { color: "var(--color-text-faint)" },
  ".od-operator": { color: "var(--syntax-keyword)", fontWeight: "600" },
  ".od-string": { color: "var(--syntax-string)" },
  ".od-number": { color: "var(--syntax-number)" },
  ".cm-lintRange": { backgroundImage: "none", textDecoration: "underline wavy var(--color-warning)", textUnderlineOffset: "3px" },
  ".cm-lintRange-error": { textDecorationColor: "var(--color-danger)" },
  ".cm-lintRange-info": { textDecorationColor: "var(--color-info)" },
  ".cm-tooltip": { border: "1px solid var(--color-border)", backgroundColor: "var(--color-surface)", boxShadow: "var(--shadow-md)", borderRadius: "6px", color: "var(--color-text)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--font-mono)", fontSize: "12px", maxHeight: "20em" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { display: "flex", justifyContent: "space-between", gap: "var(--space-4)", padding: "2px 8px", lineHeight: "1.6" },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--color-accent)", color: "var(--color-on-accent)" },
  ".cm-completionDetail": { marginLeft: "0", fontStyle: "normal", fontFamily: "var(--font-ui)", opacity: "0.75" },
  ".cm-diagnostic-error": { borderLeftColor: "var(--color-danger)" },
  ".cm-diagnostic-warning": { borderLeftColor: "var(--color-warning)" },
});

function mark() {
  if (!view) return;
  const end = view.state.doc.length;
  view.dispatch(setDiagnostics(view.state, props.problems.filter((p) => p.from < p.to && p.to <= end).map(({ from, to, severity, message }) => ({ from, to, severity, message }))));
}

onMounted(() => {
  view = new EditorView({
    parent: host.value!,
    state: EditorState.create({
      doc: props.modelValue,
      extensions: [
        history(),
        // One line only: pasted line breaks become spaces.
        EditorState.transactionFilter.of((tr) => {
          if (tr.newDoc.lines === 1) return tr;
          const text = tr.newDoc.toString();
          return [tr, { changes: [...text.matchAll(/\n/g)].map((m) => ({ from: m.index, to: m.index + 1, insert: " " })), sequential: true }];
        }),
        autocompletion({ override: [complete], icons: false, activateOnTyping: true, interactionDelay: 0 }),
        colours,
        theme,
        placeholderText(props.placeholder),
        EditorView.contentAttributes.of({ "aria-label": props.label, spellcheck: "false", autocapitalize: "off" }),
        Prec.highest(keymap.of([{ key: "Tab", run: acceptCompletion }])),
        keymap.of([...completionKeymap, { key: "Enter", run: () => (emit("run"), true) }, { key: "Mod-Enter", run: () => (emit("run"), true) }, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) emit("update:modelValue", u.state.doc.toString());
          const typed = u.transactions.some((tr) => tr.isUserEvent("input.type"));
          const before = u.state.sliceDoc(Math.max(0, u.state.selection.main.head - 1), u.state.selection.main.head);
          const joining = () => suggest(u.state.doc.toString(), u.state.selection.main.head, props.known)?.options[0]?.kind === "join";
          if (typed && /[\s('=<>!]/.test(before) && !joining()) setTimeout(() => view && startCompletion(view));
          if (u.focusChanged && u.view.hasFocus && u.state.doc.length === 0) setTimeout(() => view?.hasFocus && startCompletion(view));
        }),
      ],
    }),
  });
  mark();
});

watch(
  () => props.modelValue,
  (value) => {
    if (view && value !== view.state.doc.toString()) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value }, selection: { anchor: value.length } });
  },
);
watch(() => props.problems, mark, { flush: "post" });
onBeforeUnmount(() => {
  view?.destroy();
  view = undefined;
});

defineExpose({ focus: () => view?.focus() });
</script>

<template>
  <div ref="host" class="odata" />
</template>

<style scoped>
.odata {
  display: flex;
  align-items: center;
  height: var(--control-height-sm);
  overflow: hidden;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface);
}
.odata:focus-within {
  border-color: var(--color-accent);
  box-shadow: 0 0 0 3px var(--color-accent-soft);
}
</style>
