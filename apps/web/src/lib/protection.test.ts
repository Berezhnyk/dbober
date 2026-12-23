import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ReportWidget from "../components/ReportWidget.vue";
import { api, ApiError, type Connection, type ProtectionRule, type WidgetData } from "./api.ts";
import { blockedText, columnLevels, guessLevel, levelOf, noteFor, protectField, protectedFields, shortTarget, target, targetText } from "./protection.ts";
import { state } from "./state.ts";

const rule = (r: Partial<ProtectionRule>) => ({ id: "r", connectionId: "c", scope: "field", database: "shop", item: "customers", field: "", level: "hidden", status: "active", reason: "", author: "person", createdAt: "", ...r }) as ProtectionRule;
const rules = (...list: ProtectionRule[]) => (state.protection = { c: { rules: list, enforcement: "dbober", signIn: null } });

describe("protected data", () => {
  beforeEach(() => {
    rules();
    state.protectDialog = null;
    state.protectionDialog = null;
  });

  it("finds how a thing is protected, by its own rule or one above it", () => {
    rules(rule({ field: "Email", level: "partial" }), rule({ scope: "table", item: "payments" }), rule({ field: "phone", status: "suggested" }));
    expect(levelOf("c", target("field", "shop", "customers", "email"))).toBe("partial");
    expect(levelOf("c", target("field", "shop", "customers", "phone"))).toBeUndefined();
    expect(levelOf("c", target("field", "shop", "payments", "iban"))).toBe("hidden");
    expect(levelOf("c", target("field", "crm", "customers", "email"))).toBeUndefined();
    expect(protectedFields("c", "shop", "customers")).toBe(1);
    expect(columnLevels("c", "shop", "customers", ["id", "email"])).toEqual({ email: "partial" });
    rules(rule({ scope: "connection", database: "", item: "" }));
    expect(levelOf("c", target("queue", "", "jobs"))).toBe("hidden");
  });

  it("opens the field's own rule, or the rule of its table", () => {
    protectField("c", target("field", "shop", "customers", "email"));
    expect(state.protectDialog?.changes).toEqual([{ ...target("field", "shop", "customers", "email"), level: "partial" }]);
    state.protectDialog = null;
    vi.spyOn(api, "connections").mockResolvedValue([] as Connection[]);
    rules(rule({ scope: "table" }));
    protectField("c", target("field", "shop", "customers", "email"));
    expect(state.protectDialog).toBeNull();
    expect(state.protectionDialog).toEqual({ connectionId: "c", focus: ["shop.customers"] });
  });

  it("puts things into words", () => {
    expect(targetText(target("container", "", "invoices"))).toBe("container invoices");
    expect(shortTarget("shop.customers.email")).toBe("customers.email");
    expect([guessLevel("birth_date", "date"), guessLevel("work_email"), guessLevel("password")]).toEqual(["year", "partial", "hidden"]);
    expect(noteFor({ hidden: ["shop.customers.email"], masked: [{ field: "shop.customers.phone", level: "partial" }] })).toBe(
      "Left out because it is protected: customers.email. Not the real values: customers.phone (partly masked).",
    );
    expect(blockedText({ reportId: "r", widgets: [{ id: "a", title: "A", fields: ["shop.customers.email"] }] })).toBe("1 widget blocked: uses protected customers.email");
  });
});

describe("a report widget that uses protected data", () => {
  const props = { widget: { id: "w", type: "table", title: "Mailing list", query: { connection: "shop", sql: "SELECT email FROM customers" } } as never, reportId: "r", params: {}, refreshKey: 0, canFix: true };

  it("says which field blocks it, and recovers once the rule is gone", async () => {
    const data = vi.spyOn(api.reports, "data").mockRejectedValueOnce(new ApiError("shop.customers.email is protected", 403, { code: "protected", protectedTargets: ["shop.customers.email"] }));
    const w = mount(ReportWidget, { props });
    await flushPromises();
    expect(w.find(".widget__blocked p").text().replace(/\s+/g, " ")).toBe("This widget uses customers.email, which is protected from reports.");
    expect(w.find(".notice--danger").exists()).toBe(false);
    expect(w.emitted("blocked")).toEqual([[["shop.customers.email"]]]);
    await w.findAll(".widget__fix button")[1]!.trigger("click");
    expect(w.emitted("rule")).toEqual([[["shop.customers.email"]]]);
    data.mockResolvedValueOnce({ fields: [{ name: "email", type: "varchar", masked: "partial" }], rows: [["a***@x.cz"]], protection: { hidden: [], masked: [{ field: "shop.customers.email", level: "partial" }] } } as unknown as WidgetData);
    await w.setProps({ refreshKey: 1 });
    await flushPromises();
    expect(w.find(".widget__blocked").exists()).toBe(false);
    expect(w.emitted("blocked")!.at(-1)).toEqual([null]);
    expect(w.find("th svg title").text()).toBe("Agents and reports see it partly masked");
    expect(w.text()).toContain("Not the real values: customers.email (partly masked).");
  });
});
