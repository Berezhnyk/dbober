<script setup lang="ts">
import { computed, ref, useId } from "vue";
import { isField, isFold, SECRET, type FormContext, type FormField, type FormFold, type FormItem, type FormValues } from "../lib/connections.ts";
import Icon from "./Icon.vue";

/** Draws a connection type's form fields. It writes into `values`. */
const props = defineProps<{ items: FormItem[]; values: FormValues; context: FormContext; /** The secret is saved and stays when its field is left empty. */ secretSaved?: boolean }>();
/** Forget the saved secret, where a connection works without one. */
const removeSecret = defineModel<boolean>("removeSecret");

const id = useId();
const shown = computed(() => props.items.map((item, i) => ({ item, key: `${id}-${i}` })).filter(({ item }) => !item.show || item.show(props.values)));
const text = (t: FormField["hint"]) => (typeof t === "function" ? t(props.values, props.context) : (t ?? ""));
const isOptional = (f: FormField) => (typeof f.optional === "function" ? f.optional(props.values) : Boolean(f.optional));

const open = ref(new Set<string>());
const toggle = (fold: FormFold) => (open.value.has(fold.fold) ? open.value.delete(fold.fold) : open.value.add(fold.fold));
const showSecret = ref(false);
const keeps = computed(() => props.secretSaved && !removeSecret.value);
</script>

<template>
  <div class="fields">
    <template v-for="{ item, key } in shown" :key="key">
      <div v-if="isFold(item)" class="fold" :class="{ 'fold--open': open.has(item.fold) }">
        <button type="button" class="fold__head" :aria-expanded="open.has(item.fold)" @click="toggle(item)">
          <Icon :name="open.has(item.fold) ? 'chevronDown' : 'chevronRight'" :size="14" />
          <strong>{{ item.fold }}</strong>
          <span class="fold__summary">{{ item.summary(values) }}</span>
        </button>
        <ConnectionFields v-if="open.has(item.fold)" class="fold__body" :items="item.items" :values="values" :context="context" />
      </div>

      <p v-else-if="!isField(item)" class="note muted">{{ text(item.note) }}</p>

      <label v-else-if="item.input === 'checkbox'" class="check box">
        <input v-model="values[item.key]" type="checkbox" />
        <span>
          {{ item.label }}
          <small v-if="text(item.hint)">{{ text(item.hint) }}</small>
        </span>
      </label>

      <div v-else class="field" :class="`field--${item.width ?? 'full'}`">
        <label :for="key">{{ item.label }} <span v-if="item.optional === true && item.key !== SECRET" class="faint">(optional)</span></label>
        <select v-if="item.input === 'select'" :id="key" v-model="values[item.key]" class="select">
          <option v-for="o in item.options" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <textarea v-else-if="item.input === 'textarea'" :id="key" v-model="values[item.key] as string" class="textarea" rows="3" spellcheck="false" :placeholder="text(item.placeholder)" />
        <input v-else-if="item.input === 'number'" :id="key" v-model.number="values[item.key]" class="input num" type="number" min="1" max="65535" :required="!isOptional(item)" />
        <div v-else-if="item.input === 'password'" class="secret">
          <input
            :id="key"
            v-model="values[item.key]"
            class="input"
            :class="{ mono: item.mono }"
            :type="showSecret ? 'text' : 'password'"
            autocomplete="new-password"
            spellcheck="false"
            :required="!isOptional(item) && !keeps"
            :placeholder="keeps ? 'Saved. Type to replace it.' : ''"
          />
          <button class="btn btn--ghost btn--icon" type="button" :aria-label="`${showSecret ? 'Hide' : 'Show'} ${item.label}`" :aria-pressed="showSecret" @click="showSecret = !showSecret">
            <Icon :name="showSecret ? 'mask' : 'eye'" :size="14" />
          </button>
        </div>
        <input
          v-else
          :id="key"
          v-model="values[item.key]"
          class="input"
          :class="{ mono: item.mono }"
          :required="!isOptional(item)"
          :placeholder="text(item.placeholder)"
          spellcheck="false"
          autocomplete="off"
        />
        <small v-if="text(item.hint)">{{ text(item.hint) }}</small>
      </div>
      <label v-if="isField(item) && item.key === SECRET && isOptional(item) && secretSaved" class="check box">
        <input v-model="removeSecret" type="checkbox" :disabled="Boolean(values[SECRET])" />
        <span>Remove the saved {{ item.label.toLowerCase() }}</span>
      </label>
    </template>
  </div>
</template>

<style scoped>
.fields {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-3);
}
.field {
  align-content: start;
  min-width: 0;
}
.field > label {
  color: var(--color-text-muted);
  font-size: var(--text-sm);
  font-weight: var(--weight-medium);
}
.field--full,
.box,
.note,
.fold {
  flex: 1 1 100%;
}
.field--half {
  flex: 1 1 40%;
}
.field--rest {
  flex: 1 1 60%;
}
.field--small {
  flex: 0 0 100px;
}
.note {
  margin: 0;
}
.box {
  align-items: flex-start;
}
.box input {
  margin-top: 2px;
}
.box span {
  display: grid;
}
.box small {
  color: var(--color-text-faint);
  font-size: var(--text-xs);
}
.secret {
  display: flex;
  gap: var(--space-1);
}
.fold {
  min-width: 0;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-surface-muted);
}
.fold__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-height: 34px;
  padding: 0 var(--space-3);
  border: 0;
  border-radius: var(--radius-md);
  background: none;
  color: var(--color-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.fold__head strong {
  flex: none;
  font-weight: var(--weight-medium);
}
.fold__summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-faint);
  font-size: var(--text-sm);
  text-align: right;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.fold__body {
  padding: var(--space-1) var(--space-3) var(--space-3);
}
</style>
