<script setup lang="ts">
import { onMounted, ref } from "vue";
import Icon from "./Icon.vue";

/** A modal dialog on the native <dialog>: focus is trapped, Escape closes it. */
const props = withDefaults(defineProps<{ title: string; width?: string; /** Keeps this height whatever is inside, where the window allows it. */ height?: string; description?: string }>(), { width: "520px" });
const emit = defineEmits<{ close: [] }>();
const dialog = ref<HTMLDialogElement>();

onMounted(() => dialog.value?.showModal());

function onCancel(event: Event) {
  event.preventDefault();
  emit("close");
}
</script>

<template>
  <dialog ref="dialog" class="modal" :style="{ width: props.width }" :aria-label="props.title" @cancel="onCancel" @mousedown.self="emit('close')">
    <div class="modal__frame" :style="{ height: props.height }">
      <header class="modal__head">
        <div>
          <slot name="title"><h2>{{ props.title }}</h2></slot>
          <p v-if="props.description" class="muted">{{ props.description }}</p>
        </div>
        <button class="btn btn--ghost btn--icon btn--sm" type="button" aria-label="Close" @click="emit('close')">
          <Icon name="x" />
        </button>
      </header>
      <div class="modal__body scroll">
        <slot />
      </div>
      <footer v-if="$slots.footer" class="modal__foot">
        <slot name="footer" />
      </footer>
    </div>
  </dialog>
</template>

<style scoped>
.modal {
  max-width: calc(100vw - 32px);
  max-height: calc(100vh - 64px);
  padding: 0;
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  color: var(--color-text);
  box-shadow: var(--shadow-lg);
}
.modal::backdrop {
  background: rgb(10 14 22 / 0.45);
}
.modal__frame {
  display: flex;
  flex-direction: column;
  max-height: calc(100vh - 64px);
}
.modal__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-4) var(--space-2);
}
.modal__head h2 {
  font-size: var(--text-lg);
}
.modal__head p {
  margin: var(--space-1) 0 0;
  font-size: var(--text-sm);
}
.modal__body {
  padding: var(--space-2) var(--space-4) var(--space-4);
  flex: 1;
  min-height: 0;
}
.modal__foot {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  border-top: var(--border-width) solid var(--color-border);
  background: var(--color-surface-muted);
  border-radius: 0 0 var(--radius-lg) var(--radius-lg);
}
</style>
