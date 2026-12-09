import { createApp } from "vue";
import App from "./App.vue";
import "./styles/tokens.css";
import "./styles/base.css";

// /r/:id is a report on its own page; everything else is the app.
const report = /^\/r\/([\w-]+)\/?$/.exec(location.pathname);
if (report) {
  const { default: ReportPage } = await import("./ReportPage.vue");
  createApp(ReportPage, { reportId: report[1] }).mount("#app");
} else {
  createApp(App).mount("#app");
}
