import { Hono } from "hono";
import { log } from "./log.ts";
import type { Store } from "./store.ts";
import type { AiKeyStatus } from "./types.ts";

/** Model providers whose API key can be saved from the UI. The env var is the one klymbak reads. */
export const AI_PROVIDERS = [
  { id: "anthropic", name: "Anthropic", env: "ANTHROPIC_API_KEY", url: "https://console.anthropic.com/settings/keys" },
  { id: "openai", name: "OpenAI", env: "OPENAI_API_KEY", url: "https://platform.openai.com/api-keys" },
  { id: "google", name: "Google Gemini", env: "GEMINI_API_KEY", url: "https://aistudio.google.com/apikey" },
  { id: "openrouter", name: "OpenRouter", env: "OPENROUTER_API_KEY", url: "https://openrouter.ai/settings/keys" },
  { id: "mistral", name: "Mistral", env: "MISTRAL_API_KEY", url: "https://console.mistral.ai/api-keys" },
  { id: "groq", name: "Groq", env: "GROQ_API_KEY", url: "https://console.groq.com/keys" },
] as const;

const SETTING = (id: string) => `ai-key:${id}`;

/**
 * API keys saved from the AI models dialog, encrypted in DBober's database. The model providers read
 * keys from process.env when a request is made, so a saved key is put there and works at once. A key
 * set in the environment when DBober started wins and cannot be changed from the UI.
 */
export class AiKeys {
  /** Env vars that were set before DBober put any saved key in. */
  private readonly fromEnvironment = new Set<string>();
  private readonly store: Store;
  /** Called after a key changes, so the agents list the models it unlocks without waiting. */
  onChange?: () => Promise<void>;

  constructor(store: Store) {
    this.store = store;
    for (const p of AI_PROVIDERS) {
      if (process.env[p.env]) this.fromEnvironment.add(p.env);
      else {
        const saved = this.saved(p.id);
        if (saved) process.env[p.env] = saved;
      }
    }
  }

  private saved(id: string): string | undefined {
    const sealed = this.store.getSetting(SETTING(id));
    if (!sealed) return undefined;
    try {
      return this.store.openSecret(sealed);
    } catch (error) {
      log.silent(`open the saved ${id} key`, error);
      return undefined;
    }
  }

  list(): AiKeyStatus[] {
    return AI_PROVIDERS.map((p) => {
      const environment = this.fromEnvironment.has(p.env);
      const key = environment ? process.env[p.env] : this.saved(p.id);
      return {
        id: p.id,
        name: p.name,
        env: p.env,
        url: p.url,
        source: environment ? "environment" : key ? "saved" : null,
        hint: key ? `…${key.slice(-4)}` : null,
      };
    });
  }

  async set(id: string, key: string | null) {
    const p = AI_PROVIDERS.find((x) => x.id === id);
    if (!p) throw new AiKeyError("Unknown provider.", 404);
    if (this.fromEnvironment.has(p.env)) throw new AiKeyError(`${p.env} is set in DBober's environment. Change it there.`, 409);
    const value = key?.trim();
    if (value) {
      if (value.length > 500 || /\s/.test(value)) throw new AiKeyError("That does not look like an API key.", 400);
      this.store.setSetting(SETTING(id), this.store.sealSecret(value));
      process.env[p.env] = value;
    } else {
      this.store.setSetting(SETTING(id), null);
      delete process.env[p.env];
    }
    await this.onChange?.().catch((error: unknown) => log.silent("refresh the model list", error));
  }
}

export class AiKeyError extends Error {
  readonly status: 400 | 404 | 409;

  constructor(message: string, status: 400 | 404 | 409) {
    super(message);
    this.status = status;
  }
}

/** Mounted under /api, behind sign-in. */
export function createAiKeysApi(keys: AiKeys) {
  const api = new Hono();
  api.onError((error, c) => {
    if (error instanceof AiKeyError) return c.json({ error: error.message }, error.status);
    if (error instanceof SyntaxError) return c.json({ error: "The request body is not valid JSON." }, 400);
    throw error;
  });
  api.get("/settings/ai-keys", (c) => c.json(keys.list()));
  api.put("/settings/ai-keys/:id", async (c) => {
    const { key } = (await c.req.json()) as { key?: unknown };
    await keys.set(c.req.param("id"), typeof key === "string" ? key : null);
    return c.json(keys.list());
  });
  api.delete("/settings/ai-keys/:id", async (c) => {
    await keys.set(c.req.param("id"), null);
    return c.json(keys.list());
  });
  return api;
}
