import { mount } from "@vue/test-utils";
import { describe, expect, it } from "vitest";
import DataGrid from "./DataGrid.vue";

describe("DataGrid", () => {
  it("renders headers, NULLs and reports edits", async () => {
    const wrapper = mount(DataGrid, {
      props: { fields: [{ name: "id", type: "long" }, { name: "name", type: "string" }], rows: [[1, null], [2, "Ada"]], editable: true },
    });
    expect(wrapper.text()).toContain("name");
    expect(wrapper.text()).toContain("NULL");
    await wrapper.findAll(".grid__cell")[3]!.trigger("dblclick");
    const input = wrapper.find("input.grid__editor");
    await input.setValue("Grace");
    await input.trigger("keydown", { key: "Enter" });
    expect(wrapper.emitted("edit")?.[0]).toEqual([1, 1, "Grace"]);
  });
});
