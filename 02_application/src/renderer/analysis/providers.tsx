import type { CoachModel, KeyStatus, ProviderId } from "../../shared/ipc/analysis.js";

export const providers: Record<ProviderId, string> = {
  openai: "OpenAI", anthropic: "Claude", gemini: "Gemini", kimi: "Kimi", qwen: "Qwen", openrouter: "OpenRouter"
};
export const providerIds = Object.keys(providers) as ProviderId[];

export function providerOf(id: string): ProviderId {
  return providerIds.find(provider => id.startsWith(provider + ":")) ?? "openai";
}
export function displayModel(id: string, models: CoachModel[]) {
  const name = models.find(m => m.id === id)?.label ?? id.replace(/^[a-z]+:/, "");
  return providerOf(id) === "openrouter" ? "OpenRouter · " + name : name;
}
export function keyFor(status: KeyStatus, model: string) {
  return status.providers[providerOf(model)] ?? "empty";
}

export function ModelOptions({ status, selected, filter = "" }: {
  status: KeyStatus; selected: string; filter?: string;
}) {
  const terms = filter.toLowerCase().trim().split(/\s+/);
  const saved = providerIds.filter(id => status.providers[id] === "saved");
  // A saved choice or historical response remains readable after removing a key.
  // With no credentials, OpenAI still provides a local preview.
  return <>
    {selected && !status.models.some(m => m.id === selected) &&
      <option disabled value={selected}>{displayModel(selected, status.models)}</option>}
    {providerIds.map(id => {
      const connected = saved.includes(id) || (!saved.length && id === "openai");
      const choices = status.models.filter(m => m.provider === id && (selected === m.id ||
        (connected && terms.every(q => m.label.toLowerCase().includes(q) || providers[id].toLowerCase().includes(q)))));
      if (!choices.length) return null;
      return <optgroup key={id} label={providers[id]}>
        {choices.map(m => <option key={m.id} value={m.id} disabled={!connected}>
          {id === "openrouter" ? "OR · " + m.label : m.label}
        </option>)}
      </optgroup>;
    })}
  </>;
}

const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD",
  minimumFractionDigits: 2, maximumFractionDigits: 6 });
export function money(value?: number | null, estimated = false) {
  if (value == null) return "—";
  return (estimated ? "≈ " : "") + (value > 0 && value < 0.000001 ? "<$0.000001" : usd.format(value));
}
