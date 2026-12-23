import { describe, expect, it } from "vitest";
import { detectConnection, looksLikeAddress, searchTypes } from "./connections.ts";

const labels = (query: string) => searchTypes(query).flatMap((g) => g.types.map((t) => t.label));

describe("detectConnection", () => {
  it("reads a MySQL URL, with its parts decoded", () => {
    expect(detectConnection(" mysql://shop%40app:p%40ss:w@db.example.com:3307/shop?ssl=true ")).toEqual({
      kind: "mysql",
      values: { host: "db.example.com", port: 3307, user: "shop@app", password: "p@ss:w", database: "shop" },
      summary: "db.example.com:3307, database shop, user shop@app",
    });
    expect(detectConnection("jdbc:mariadb://localhost/x")?.values).toEqual({ host: "localhost", database: "x" });
  });

  it("never shows a secret in the summary", () => {
    for (const text of [
      "mysql://u:hunter2@h/db",
      "DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=hunter2==;EndpointSuffix=core.windows.net",
      "https://acme.blob.core.windows.net/c?sv=2024&sig=hunter2",
    ])
      expect(detectConnection(text)!.summary, text).not.toContain("hunter2");
  });

  it("reads Azure Storage connection strings and addresses", () => {
    const text = "DefaultEndpointsProtocol=https;AccountName=acme;AccountKey=k==;EndpointSuffix=core.windows.net";
    expect(detectConnection(text)).toMatchObject({ kind: "azure-storage", values: { auth: "connectionString", password: text } });
    expect(detectConnection("https://acme.table.core.windows.net/")).toMatchObject({ kind: "azure-storage", values: { auth: "entra", accountName: "acme", endpointSuffix: "" } });
    expect(detectConnection("https://acme.blob.core.chinacloudapi.cn/?sig=x")).toMatchObject({ values: { auth: "sas", password: "sig=x", endpointSuffix: "core.chinacloudapi.cn" } });
  });

  it("reads lake locations and Fabric servers, and tells OneLake from a SQL endpoint", () => {
    expect(detectConnection("s3://bucket/lake")?.kind).toBe("delta");
    expect(detectConnection("abfss://ws@onelake.dfs.fabric.microsoft.com/lh/Tables")?.kind).toBe("delta");
    expect(detectConnection("abc.datawarehouse.fabric.microsoft.com")?.values).toEqual({ server: "abc.datawarehouse.fabric.microsoft.com" });
    expect(detectConnection("Data Source=abc.datawarehouse.fabric.microsoft.com,1433;Initial Catalog=lh")?.values).toEqual({ server: "abc.datawarehouse.fabric.microsoft.com", database: "lh" });
    expect(detectConnection("https://app.fabric.microsoft.com/groups/me")).toBeNull();
  });

  it("leaves words and unknown addresses alone", () => {
    for (const text of ["", "mysql", "lake", "postgres://u@h/db"]) expect(detectConnection(text), text).toBeNull();
    expect(looksLikeAddress("postgres://u@h/db")).toBe(true);
    expect(looksLikeAddress("Server=x;Database=y")).toBe(true);
    expect(looksLikeAddress("azure storage")).toBe(false);
  });
});

describe("searchTypes", () => {
  it("finds types by name, hint and group", () => {
    expect(labels("")).toEqual(["MySQL", "Delta Lake", "Fabric SQL", "Azure Storage"]);
    expect(labels("mariadb")).toEqual(["MySQL"]);
    expect(labels("lake s3")).toEqual(["Delta Lake"]);
    expect(labels("onelake")).toEqual(["Delta Lake", "Fabric SQL"]);
    expect(labels("azure data lake")).toEqual(["Delta Lake", "Fabric SQL"]);
    expect(labels("nope")).toEqual([]);
  });
});
