import { flushPromises, mount, type VueWrapper } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConnection } from "../../../server/src/connections/index.ts";
import { api, type Connection, type ConnectionInput } from "../lib/api.ts";
import { state } from "../lib/state.ts";
import ConnectionDialog from "./ConnectionDialog.vue";

const saved = (input: Record<string, unknown>, hasPassword = true) =>
  ({ ...parseConnection({ name: "Saved", ...input }), id: "c1", hasPassword, protectedCount: 0, suggestedCount: 0, createdAt: "", updatedAt: "" }) as unknown as Connection;

describe("ConnectionDialog", () => {
  let wrapper: VueWrapper;
  const create = vi.spyOn(api, "createConnection");
  const update = vi.spyOn(api, "updateConnection");
  const test = vi.spyOn(api, "testConnection");
  vi.spyOn(api, "connections").mockResolvedValue([]);
  vi.spyOn(api, "databases").mockResolvedValue([]);
  vi.spyOn(api.azure, "resources").mockResolvedValue({ tables: [], containers: [], queues: [] } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    HTMLDialogElement.prototype.showModal ??= () => {};
    create.mockImplementation(async (input) => ({ ...input, id: "new" }) as never);
    update.mockResolvedValue({} as never);
    test.mockResolvedValue({ version: "8", latencyMs: 1, summary: "Connected" });
    state.info = { inDocker: false } as never;
  });
  afterEach(() => wrapper.unmount());

  const button = (text: string) => wrapper.findAll("button").find((b) => b.text().includes(text))!;
  /** The control with this label. */
  const field = (label: string) => {
    const l = wrapper.findAll("label").find((x) => x.text().startsWith(label));
    if (!l) throw new Error(`No field "${label}" in: ${wrapper.text()}`);
    return l.attributes("for") ? wrapper.find(`[id="${l.attributes("for")}"]`) : l.find("input");
  };
  const submit = async () => {
    await wrapper.find("form").trigger("submit");
    await flushPromises();
  };
  /** What the server would save. */
  const sent = () => parseConnection((create.mock.lastCall?.[0] ?? update.mock.lastCall?.[1]) as ConnectionInput);
  const open = (connection?: Connection) => (wrapper = mount(ConnectionDialog, { props: { connection } }));

  it("goes from a pasted address to a filled-in form", async () => {
    open();
    await wrapper.find("input").setValue("mysql://app:s3cret@db:3307/shop");
    await wrapper.find("input").trigger("keydown", { key: "Enter" });
    expect((field("Host").element as HTMLInputElement).value).toBe("db");
    await submit();
    expect(sent()).toMatchObject({ kind: "mysql", name: "app@db", host: "db", port: 3307, user: "app", password: "s3cret", database: "shop" });
  });

  it("keeps what was filled in when the type changes and back", async () => {
    open();
    await button("MySQL").trigger("click");
    await field("Host").setValue("db");
    await field("Name").setValue("Prod");
    await button("Change type").trigger("click");
    await button("Fabric SQL").trigger("click");
    expect((field("Name").element as HTMLInputElement).value).toBe("Prod");
    await button("Change type").trigger("click");
    await button("MySQL").trigger("click");
    expect((field("Host").element as HTMLInputElement).value).toBe("db");
  });

  it("offers the ways to sign in that fit a lake's location", async () => {
    open();
    await button("Delta Lake").trigger("click");
    await field("Location").setValue("s3://bucket/lake");
    expect(wrapper.text()).toContain("Secret access key");
    await field("Location").setValue("abfss://c@acme.dfs.core.windows.net/lake");
    await button("Service principal").trigger("click");
    await field("Tenant id").setValue("t");
    await field("Client id").setValue("c");
    await field("Client secret").setValue(" s ");
    await submit();
    expect(sent()).toMatchObject({ name: "lake", password: "s", readOnly: true, delta: { storage: "azure", auth: "servicePrincipal", tenantId: "t", clientId: "c" } });
  });

  it.each([
    ["mysql", { host: "db", port: 3306, user: "u", database: "shop", ssl: { enabled: true, rejectUnauthorized: false, ca: "PEM", allowPublicKeyRetrieval: false } }],
    ["fabric", { host: "x.datawarehouse.fabric.microsoft.com", port: 1444, fabric: { database: "lh", auth: "servicePrincipal", tenantId: "t", clientId: "c" } }],
    ["azure-storage", { azure: { auth: "entra", accountName: "acme", endpointSuffix: "core.chinacloudapi.cn", entraMethod: "clientSecret", tenantId: "t", clientId: "c" } }],
    ["azure-storage", { azure: { auth: "connectionString" } }],
    [
      "delta",
      {
        delta: { storage: "s3", location: "s3://b/l", discover: false, depth: 3, tables: [{ schema: "fin", name: "a", path: "x/a" }], auth: "keys", region: "eu-west-1", endpoint: "minio:9000", urlStyle: "path", useSsl: false, keyId: "k" },
      },
    ],
    ["delta", { delta: { storage: "gcs", location: "gs://b/l", auth: "hmac", keyId: "k" } }],
    ["delta", { delta: { storage: "azure", location: "az://c/l", auth: "accountKey", accountName: "acme" } }],
  ])("saves an unchanged %s connection as it was, and keeps its secret", async (kind, settings) => {
    const connection = saved({ kind, color: "red", tags: ["a"], assistant: true, ...settings });
    open(connection);
    await submit();
    expect(update.mock.lastCall?.[0]).toBe("c1");
    expect(sent()).toEqual({ ...parseConnection(connection), password: undefined });
  });

  it("asks for a new secret when the way of signing in changes", async () => {
    open(saved({ kind: "azure-storage", azure: { auth: "accountKey", accountName: "acme" } }));
    expect(field("Account key").attributes("required")).toBeUndefined();
    await field("Account key").setValue("typed-key");
    await button("SAS token").trigger("click");
    expect((field("SAS token").element as HTMLInputElement).value).toBe("");
    expect(field("SAS token").attributes("required")).toBeDefined();
    await button("Entra ID").trigger("click");
    await submit();
    expect(sent().password).toBe("");
  });

  it("recommends Fabric SQL for a lakehouse in Fabric, and takes the sign-in along", async () => {
    open();
    await button("Delta Lake").trigger("click");
    await field("Location").setValue("abfss://lake@acme.dfs.core.windows.net/shop");
    expect(wrapper.text()).not.toContain("Fabric SQL suits it better");
    await field("Location").setValue("abfss://ws@onelake.dfs.fabric.microsoft.com/shop.Lakehouse/Tables");
    expect(wrapper.text()).toContain("Fabric SQL suits it better");
    await button("Service principal").trigger("click");
    await field("Tenant id").setValue("t");
    await field("Client id").setValue("c");
    await field("Client secret").setValue("s");
    await button("Use Fabric SQL").trigger("click");
    await field("Server").setValue("x.datawarehouse.fabric.microsoft.com");
    await submit();
    expect(sent()).toMatchObject({ kind: "fabric", password: "s", fabric: { database: "shop", auth: "servicePrincipal", tenantId: "t", clientId: "c" } });
  });

  it("can remove a saved MySQL password", async () => {
    open(saved({ kind: "mysql", host: "db", user: "u" }));
    await field("Remove the saved password").setValue(true);
    await submit();
    expect(sent().password).toBe("");
  });

  it("starts production connections with the assistant off", async () => {
    open();
    await button("MySQL").trigger("click");
    await wrapper.find('input[value="red"]').setValue(true);
    await submit();
    expect(sent()).toMatchObject({ color: "red", assistant: false });
  });

  it("drops a test result when a setting changes", async () => {
    open();
    await button("MySQL").trigger("click");
    await button("Test connection").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("Connected");
    await field("Host").setValue("other");
    expect(wrapper.text()).not.toContain("Connected");
  });
});
