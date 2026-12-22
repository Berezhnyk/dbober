import { createApp, type App as VueApp } from "vue";
import App from "./App.vue";
import { captureUiErrors } from "./lib/logs.ts";
import "./styles/tokens.css";
import "./styles/base.css";

function start(app: VueApp) {
  captureUiErrors(app);
  app.mount("#app");
}

// /r/:id is a report on its own page; everything else is the app.
const report = /^\/r\/([\w-]+)\/?$/.exec(location.pathname);
if (report) {
  const { default: ReportPage } = await import("./ReportPage.vue");
  start(createApp(ReportPage, { reportId: report[1] }));
} else {
  start(createApp(App));
}
