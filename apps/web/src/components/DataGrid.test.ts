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

  it("sets nullable cells to NULL and refuses NOT NULL columns", async () => {
    const wrapper = mount(DataGrid, {
      attachTo: document.body,
      props: {
        fields: [{ name: "id", type: "long", nullable: false }, { name: "note", type: "string", nullable: true }],
        rows: [[1, "hi"]],
        editable: true,
      },
    });
    const cells = wrapper.findAll(".grid__cell");
    // The editor offers a NULL button only for the nullable column.
    await cells[0]!.trigger("dblclick");
    expect(wrapper.find(".grid__nullbtn").exists()).toBe(false);
    await wrapper.find("input.grid__editor").trigger("keydown", { key: "Escape" });
    await cells[1]!.trigger("dblclick");
    await wrapper.find(".grid__nullbtn").trigger("mousedown");
    expect(wrapper.emitted("edit")?.[0]).toEqual([0, 1, null]);
    // Delete on a NOT NULL cell does nothing.
    await cells[0]!.trigger("mousedown");
    await wrapper.find(".grid__viewport").trigger("keydown", { key: "Delete" });
    expect(wrapper.emitted("edit")).toHaveLength(1);
    // The cell menu sets NULL too.
    await cells[1]!.trigger("contextmenu");
    const item = [...document.querySelectorAll<HTMLButtonElement>(".grid__menu button")].find((b) => b.textContent?.startsWith("Set to NULL"));
    expect(item?.disabled).toBe(false);
    item!.click();
    expect(wrapper.emitted("edit")?.[1]).toEqual([0, 1, null]);
    wrapper.unmount();
  });
});
