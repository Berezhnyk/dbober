import { describe, expect, test } from "vitest";
import { pdfFileName } from "./pdf.ts";

describe("pdfFileName", () => {
  test("uses the title and today's date, without characters files can't hold", () => {
    const today = new Date().toISOString().slice(0, 10);
    expect(pdfFileName("Sales: Q1/Q2 *draft*")).toBe(`Sales Q1Q2 draft ${today}.pdf`);
    expect(pdfFileName("   ")).toBe(`report ${today}.pdf`);
  });
});
