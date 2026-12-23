import { describe, expect, it } from "vitest";
import { detectConnection, looksLikeAddress, searchTypes } from "./connections.ts";

const labels = (query: string) => searchTypes(query).flatMap((g) => g.types.map((t) => t.label));

describe("detectConnection", () => {
  it("reads a MySQL URL, with its parts decoded", () => {
    expect(detectConnection(" mysql://shop%40app:p%40ss:w@db.example.com:3307/shop?ssl=true ")).toEqual({
      kind: "mysql",
      values: { host: "db.example.com", port: 3307, user: "shop@app", password: "p@ss:w", database: "shop", tls: true, verify: true },
      summary: "db.example.com:3307, database shop, user shop@app",
    });
    expect(detectConnection("jdbc:mariadb://localhost/x")?.values).toEqual({ host: "localhost", database: "x" });
  });

  it.each([
    ["mysql+pymysql://u:p@h/db?ssl-mode=REQUIRED", { host: "h", user: "u", password: "p", database: "db", tls: true, verify: false }],
    ["jdbc:mysql://h:3307/db?user=u&password=p%26w&useSSL=false&allowPublicKeyRetrieval=true", { host: "h", port: 3307, user: "u", password: "p&w", database: "db", publicKey: true }],
    ['mysql://u:p@h/db?ssl={"rejectUnauthorized":false}', { host: "h", user: "u", password: "p", database: "db", tls: true, verify: false }],
    ["Server=h;Port=3306;Database=db;Uid=u;Pwd='a;b';SslMode=VerifyFull", { host: "h", port: 3306, database: "db", user: "u", password: "a;b", tls: true, verify: true }],
    ["Driver={MySQL ODBC 8.0 Unicode Driver};Server=h;Database=db;User=u;Password={p}}w};", { host: "h", database: "db", user: "u", password: "p}w" }],
    ["server=h;uid=u;pwd=p;database=db", { host: "h", database: "db", user: "u", password: "p" }],
    ['DATABASE_URL="mysql://u:p@h/db"', { host: "h", user: "u", password: "p", database: "db" }],
  ])("reads everything in %s", (text, values) => {
    expect(detectConnection(text)).toMatchObject({ kind: "mysql" });
    expect(detectConnection(text)!.values).toEqual(values);
  });

  it("does not take another database's string for MySQL", () => {
    for (const text of ["Server=tcp:x.database.windows.net,1433;Database=d;Uid=u;Pwd=p", "Host=h;Port=5432;Database=d;Username=u;Password=p", "Driver={ODBC Driver 18 for SQL Server};Server=h;Uid=u;Pwd=p", "Server=h;Database=d;User Id=u;Password=p"])
      expect(detectConnection(text), text).toBeNull();
  });

  it("reads a service principal from a Fabric connection string", () => {
    const id = "11111111-2222-3333-4444-555555555555";
    const server = "abc.datawarehouse.fabric.microsoft.com";
    const values = { server, database: "my lake", auth: "servicePrincipal", clientId: id, password: "s" };
    expect(detectConnection(`Driver={ODBC Driver 18 for SQL Server};Server=tcp:${server},1433;Database={my lake};Uid=${id};Pwd={s};Encrypt=yes;Authentication=ActiveDirectoryServicePrincipal`)?.values).toEqual(values);
    expect(detectConnection(`jdbc:sqlserver://${server}:1433;database=my lake;user=${id}@acme.com;password=s;encrypt=true;authentication=ActiveDirectoryServicePrincipal`)?.values).toEqual({ ...values, tenantId: "acme.com" });
    expect(detectConnection(`Data Source=${server};Initial Catalog=lh;Authentication=Active Directory Interactive;User ID=me@acme.com`)?.values).toEqual({ server, database: "lh" });
  });

  it("never shows a secret in the summary", () => {
    for (const text of [
      "Server=h;Port=3306;Uid=u;Pwd=hunter2",
      "Server=abc.datawarehouse.fabric.microsoft.com;Database=d;Uid=11111111-2222-3333-4444-555555555555;Pwd=hunter2",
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
    expect(detectConnection("https://onelake.dfs.fabric.microsoft.com/ws/lh.Lakehouse/Tables")?.values).toEqual({ location: "abfss://ws@onelake.dfs.fabric.microsoft.com/lh.Lakehouse/Tables" });
    expect(detectConnection("https://acme.dfs.core.windows.net/lake/shop")?.values).toEqual({ location: "abfss://lake@acme.dfs.core.windows.net/shop" });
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
