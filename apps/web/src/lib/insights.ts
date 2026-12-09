import { createAgentClient, createAgentStore } from "@klymbak/vue";

/** One klymbak store per project, kept while the app is open so switching tabs keeps the conversation. */
const stores = new Map<string, ReturnType<typeof createAgentStore>>();

export function insightsStore(projectId: string) {
  let store = stores.get(projectId);
  if (!store) {
    store = createAgentStore({
      client: createAgentClient({ baseUrl: "/api/insights", credentials: "same-origin", headers: { "x-dbober-project": projectId } }),
    });
    stores.set(projectId, store);
  }
  return store;
}

export function forgetInsightsStore(projectId: string) {
  stores.get(projectId)?.dispose();
  stores.delete(projectId);
}
