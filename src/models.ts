import fs from "node:fs";

// Model catalog synced from the harness. When TREEBOOK_MODEL_CATALOG points
// at dsh's settings.yaml (which magpie maintains), the reader's writer-model
// dropdowns show exactly the providers/models dsh shows. The file is re-read
// on every request, so magpie-side changes appear without a restart.
// Only provider/model names and reasoning levels are extracted — never keys.

export interface CatalogModel {
  id: string;
  name: string;
  reasoningEfforts: string[];
}
export interface CatalogProvider {
  id: string;
  displayName: string;
  models: CatalogModel[];
}

const unquote = (s: string) => s.trim().replace(/^["']|["']$/g, "");

export function parseDshSettings(text: string): CatalogProvider[] {
  const providers: CatalogProvider[] = [];
  let provider: CatalogProvider | null = null;
  let model: CatalogModel | null = null;
  let inReasoning = false;
  for (const line of text.split("\n")) {
    const indent = line.length - line.trimStart().length;
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    if (indent === 4 && t.endsWith(":") && !t.startsWith("-")) {
      provider = { id: t.slice(0, -1), displayName: t.slice(0, -1), models: [] };
      providers.push(provider);
      model = null;
      inReasoning = false;
    } else if (!provider) {
      continue;
    } else if (indent === 6 && t.startsWith("displayName:")) {
      provider.displayName = unquote(t.slice("displayName:".length));
    } else if (indent === 8 && t.startsWith("- id:")) {
      model = { id: unquote(t.slice("- id:".length)), name: "", reasoningEfforts: [] };
      provider.models.push(model);
      inReasoning = false;
    } else if (model && indent === 10 && t.startsWith("name:")) {
      model.name = unquote(t.slice("name:".length));
    } else if (model && indent === 10 && t === "reasoningEfforts:") {
      inReasoning = true;
    } else if (model && inReasoning && indent === 12 && t.includes(":")) {
      model.reasoningEfforts.push(unquote(t.split(":")[0]));
    } else if (indent <= 10) {
      inReasoning = false;
    }
  }
  for (const p of providers) for (const m of p.models) if (!m.name) m.name = m.id;
  return providers.filter((p) => p.models.length > 0);
}

export function modelCatalog(): { source: string | null; providers: CatalogProvider[] } {
  const file = process.env.TREEBOOK_MODEL_CATALOG;
  if (!file) return { source: null, providers: [] };
  try {
    const providers = parseDshSettings(fs.readFileSync(file, "utf8"));
    // dsh's built-in DeepSeek route is not in settings.yaml; surface it too.
    if (!providers.some((p) => p.id === "deepseek-official")) {
      providers.push({
        id: "deepseek-official",
        displayName: "DeepSeek 官方（dsh 内置）",
        models: [
          { id: "pro", name: "DeepSeek Pro", reasoningEfforts: ["off"] },
          { id: "deepseek-flash", name: "DeepSeek Flash", reasoningEfforts: ["off"] },
        ],
      });
    }
    return { source: file, providers };
  } catch {
    return { source: null, providers: [] };
  }
}
