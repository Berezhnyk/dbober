import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, test } from "node:test";
import { AiKeys, createAiKeysApi } from "../src/ai-keys.ts";
import { PasswordAuth } from "../src/auth.ts";
import { SecretBox } from "../src/crypto.ts";
import { createDesktopApi, freePath, keyFromBase64, readFirstLine, safeName } from "../src/desktop.ts";
import { Store } from "../src/store.ts";

const dir = () => mkdtempSync(join(tmpdir(), "dbober-desktop-"));
const json = (method: string, body?: unknown) => ({
  method,
  headers: body === undefined ? undefined : { "content-type": "application/json" },
  body: body === undefined ? undefined : JSON.stringify(body),
});

describe("desktop downloads", () => {
  test("file names lose folders and characters Windows refuses", () => {
    assert.equal(safeName("../../etc/passwd"), "passwd");
    assert.equal(safeName("C:\\Users\\x\\report.csv"), "report.csv");
    assert.equal(safeName('a<b>:c"d|e?f*.csv'), "a_b__c_d_e_f_.csv");
    assert.equal(safeName(".hidden"), "hidden");
    assert.equal(safeName(""), "download");
  });

  test("an existing file is never overwritten", () => {
    const d = dir();
    assert.equal(freePath(d, "orders.csv"), join(d, "orders.csv"));
    writeFileSync(join(d, "orders.csv"), "x");
    assert.equal(freePath(d, "orders.csv"), join(d, "orders (1).csv"));
    writeFileSync(join(d, "orders (1).csv"), "x");
    assert.equal(freePath(d, "orders.csv"), join(d, "orders (2).csv"));
  });

  test("POST /desktop/save writes into the downloads folder", async () => {
    const d = dir();
    const api = createDesktopApi(d);
    const res = await api.request("/desktop/save", json("POST", { name: "../shop.csv", content: "a,b\n1,2" }));
    assert.equal(res.status, 200);
    const { path } = (await res.json()) as { path: string };
    assert.equal(path, join(d, "shop.csv"));
    assert.equal(readFileSync(path, "utf8"), "a,b\n1,2");
    assert.equal((await api.request("/desktop/save", json("POST", { name: 1 }))).status, 400);
  });
});

describe("access token from the desktop shell", () => {
  test("is used instead of a generated, saved one", () => {
    const d = dir();
    const auth = new PasswordAuth({ dataDir: d, token: "launch-token" });
    assert.equal(auth.mode, "token");
    assert.equal(auth.token, "launch-token");
    assert.equal(auth.tokenFile, undefined);
    assert.ok(auth.verify("launch-token"));
    assert.ok(!auth.verify("other"));
  });

  test("a password still wins", () => {
    const auth = new PasswordAuth({ dataDir: dir(), token: "launch-token", password: "a-long-password" });
    assert.equal(auth.mode, "password");
  });
});

describe("AI keys saved from the UI", () => {
  test("are encrypted, put in the environment, and removable", async () => {
    const saved = process.env.MISTRAL_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    try {
      const d = dir();
      const store = new Store(d, SecretBox.fromDataDir(d));
      let changes = 0;
      const keys = new AiKeys(store);
      keys.onChange = async () => void changes++;
      const api = createAiKeysApi(keys);

      const put = await api.request("/settings/ai-keys/mistral", json("PUT", { key: "  mk-123456789  " }));
      assert.equal(put.status, 200);
      const mistral = ((await put.json()) as { id: string; source: string; hint: string }[]).find((k) => k.id === "mistral")!;
      assert.deepEqual([mistral.source, mistral.hint], ["saved", "…6789"]);
      assert.equal(process.env.MISTRAL_API_KEY, "mk-123456789");
      assert.equal(changes, 1);
      const sealed = store.getSetting("ai-key:mistral")!;
      assert.ok(sealed && !sealed.includes("mk-123456789"), "stored encrypted");

      // A restart reads it back into the environment.
      delete process.env.MISTRAL_API_KEY;
      new AiKeys(store);
      assert.equal(process.env.MISTRAL_API_KEY, "mk-123456789");

      assert.equal((await api.request("/settings/ai-keys/mistral", json("DELETE"))).status, 200);
      assert.equal(process.env.MISTRAL_API_KEY, undefined);
      assert.equal(store.getSetting("ai-key:mistral"), undefined);

      assert.equal((await api.request("/settings/ai-keys/mistral", json("PUT", { key: "has space" }))).status, 400);
      assert.equal((await api.request("/settings/ai-keys/nope", json("PUT", { key: "x" }))).status, 404);
      store.close();
    } finally {
      if (saved === undefined) delete process.env.MISTRAL_API_KEY;
      else process.env.MISTRAL_API_KEY = saved;
    }
  });

  test("a key from the environment is shown but cannot be changed", async () => {
    const saved = process.env.GROQ_API_KEY;
    process.env.GROQ_API_KEY = "env-key-9999";
    try {
      const d = dir();
      const store = new Store(d, SecretBox.fromDataDir(d));
      const keys = new AiKeys(store);
      const groq = keys.list().find((k) => k.id === "groq")!;
      assert.deepEqual([groq.source, groq.hint], ["environment", "…9999"]);
      const res = await createAiKeysApi(keys).request("/settings/ai-keys/groq", json("PUT", { key: "other" }));
      assert.equal(res.status, 409);
      assert.equal(process.env.GROQ_API_KEY, "env-key-9999");
      store.close();
    } finally {
      if (saved === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = saved;
    }
  });
});

describe("encryption key from the desktop shell", () => {
  test("is the first line on stdin, even when it arrives in pieces", async () => {
    const input = new PassThrough();
    const line = readFirstLine(input);
    input.write("abc");
    input.write("def\nmore");
    assert.equal(await line, "abcdef");
  });

  test("fails when stdin closes first, or nothing comes", async () => {
    const closed = new PassThrough();
    const line = readFirstLine(closed);
    closed.end("partial");
    await assert.rejects(line, /closed before/);
    await assert.rejects(readFirstLine(new PassThrough(), 50), /no encryption key/);
  });

  test("must be 32 bytes of base64, the same form as secret.key", () => {
    const key = Buffer.alloc(32, 7);
    assert.deepEqual(keyFromBase64(key.toString("base64")), key);
    assert.throws(() => keyFromBase64(Buffer.alloc(16).toString("base64")), /32 bytes/);
    // A box from the keychain key opens what the secret.key file sealed.
    const d = dir();
    const sealed = SecretBox.fromDataDir(d).encrypt("hunter2");
    const fileKey = readFileSync(join(d, "secret.key"), "utf8").trim();
    assert.equal(new SecretBox(keyFromBase64(fileKey)).decrypt(sealed), "hunter2");
  });
});
