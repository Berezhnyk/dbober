import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type Connection } from "../lib/api.ts";
import { state } from "../lib/state.ts";
import SchemaTree from "./SchemaTree.vue";

const connection = (id: string, kind: Connection["kind"], tags: string[] = []) => ({ id, kind, name: id, color: "none", tags }) as unknown as Connection;

describe("SchemaTree", () => {
  let wrapper: VueWrapper;
  const databases = vi.spyOn(api, "databases");
  const tables = vi.spyOn(api, "tables");
  const resources = vi.spyOn(api.azure, "resources");

  beforeEach(() => {
    vi.clearAllMocks();
    databases.mockResolvedValue(["shop"]);
    tables.mockResolvedValue([]);
    resources.mockResolvedValue({ tables: ["Devices"], containers: [], queues: [] } as never);
    state.connections = [];
    state.connectionsLoaded = true;
    state.expanded.clear();
    state.databases = {};
    state.tables = {};
    state.azure = {};
  });
  afterEach(() => wrapper.unmount());

  it.each(["mysql", "delta", "azure-storage"] as const)("loads a new %s connection that starts open", async (kind) => {
    wrapper = mount(SchemaTree);
    // What the connection dialog does after saving.
    state.connections = [connection("new", kind, ["test"])];
    state.expanded.add("c:new");
    await flushPromises();
    expect(wrapper.text()).not.toContain("Connecting…");
    expect(wrapper.text()).toContain(kind === "azure-storage" ? "Blob containers" : "shop");
    expect(databases).toHaveBeenCalledTimes(kind === "azure-storage" ? 0 : 1);
    expect(resources).toHaveBeenCalledTimes(kind === "azure-storage" ? 1 : 0);
  });

  it("loads a restored connection that was open before it was deleted", async () => {
    state.expanded.add("c:back");
    wrapper = mount(SchemaTree);
    await flushPromises();
    expect(databases).not.toHaveBeenCalled();
    state.connections = [connection("back", "azure-storage")];
    await flushPromises();
    expect(resources).toHaveBeenCalledTimes(1);
    expect(wrapper.text()).toContain("Blob containers");
  });

  it("loads nodes left open last time, and retries a failed connection when it is reopened", async () => {
    state.connections = [connection("a", "mysql")];
    state.expanded.add("c:a").add("d:a:shop");
    databases.mockRejectedValueOnce(new Error("Access denied"));
    wrapper = mount(SchemaTree);
    await flushPromises();
    expect(tables).toHaveBeenCalledWith("a", "shop");
    expect(wrapper.text()).toContain("Access denied");
    const row = wrapper.find(".node--connection .node__main");
    await row.trigger("click");
    await row.trigger("click");
    await flushPromises();
    expect(databases).toHaveBeenCalledTimes(2);
    expect(wrapper.text()).toContain("shop");
  });
});
