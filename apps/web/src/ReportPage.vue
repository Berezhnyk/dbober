<script setup lang="ts">
import { onMounted, ref } from "vue";
import ReportView from "./components/ReportView.vue";
import { api, setUnauthorizedHandler } from "./lib/api.ts";
import { applyTheme, errorText } from "./lib/state.ts";

/** /r/:id — a report on its own page, behind the same sign-in as the app. */
const props = defineProps<{ reportId: string }>();
const ready = ref(false);
const needsLogin = ref(false);
const password = ref("");
const loginError = ref<string | null>(null);

setUnauthorizedHandler(() => (needsLogin.value = true));

async function boot() {
  const info = await api.info();
  needsLogin.value = info.authRequired && !info.authenticated;
  ready.value = true;
}

async function login() {
  loginError.value = null;
  try {
    await api.login(password.value);
    needsLogin.value = false;
  } catch (e) {
    loginError.value = errorText(e);
  }
}

onMounted(() => {
  applyTheme();
  void boot();
});
</script>

<template>
  <div v-if="!ready" class="splash"><span class="spinner" /></div>
  <main v-else-if="needsLogin" class="login">
    <form class="login__card" @submit.prevent="login">
      <h1>Sign in to see this report</h1>
      <p class="muted">Enter the password set in DBOBER_PASSWORD.</p>
      <input v-model="password" class="input" type="password" autocomplete="current-password" placeholder="Password" aria-label="Password" autofocus />
      <p v-if="loginError" class="error" role="alert">{{ loginError }}</p>
      <button class="btn btn--primary" type="submit">Sign in</button>
    </form>
  </main>
  <div v-else class="page">
    <a class="brand" href="/"><img src="/favicon.svg" alt="" width="18" height="18" /> DBober</a>
    <ReportView :report-id="props.reportId" standalone />
  </div>
</template>

<style scoped>
.splash,
.login {
  display: grid;
  place-items: center;
  min-height: 100vh;
  background: var(--color-canvas);
}
.login__card {
  display: grid;
  gap: var(--space-3);
  width: 340px;
  padding: var(--space-5);
  border: var(--border-width) solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-surface);
  box-shadow: var(--shadow-md);
}
.login__card h1 {
  margin: 0;
  font-size: var(--text-lg);
}
.login__card p {
  margin: 0;
}
.error {
  color: var(--color-danger);
}
/* The app keeps body from scrolling (it lays out panes itself), so this page scrolls on its own. */
.page {
  height: 100%;
  overflow-y: auto;
  background: var(--color-canvas);
}
.brand {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin: var(--space-4) var(--space-5) 0;
  color: var(--color-text-muted);
  font-weight: var(--weight-strong);
  text-decoration: none;
}
@media print {
  .brand {
    display: none;
  }
  .page {
    height: auto;
    overflow: visible;
  }
}
</style>
