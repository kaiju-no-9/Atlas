import { useEffect, useState, type FormEvent } from "react";
import { z } from "zod";
import { sendMessage } from "../../../src/protocol/client";

const SettingsResponseSchema = z.object({
  provider: z.enum(["openrouter", "openai", "anthropic"]),
  model: z.string(),
  rememberKey: z.boolean(),
  hasApiKey: z.boolean(),
  hasBraveSearchApiKey: z.boolean(),
  enableVisualPerception: z.boolean(),
  enableLocalOcrRedaction: z.boolean(),
  restrictedDomains: z.array(z.string()),
});
type SettingsResponse = z.infer<typeof SettingsResponseSchema>;

const defaults: SettingsResponse = { provider: "openrouter", model: "openai/gpt-4o-mini", rememberKey: false, hasApiKey: false, hasBraveSearchApiKey: false, enableVisualPerception: false, enableLocalOcrRedaction: true, restrictedDomains: ["chase.com", "bankofamerica.com", "accounts.google.com", "healthcare.gov"] };

export function SettingsView({ onBack }: { onBack: () => void }) {
  const [settings, setSettings] = useState(defaults);
  const [apiKey, setApiKey] = useState("");
  const [braveSearchApiKey, setBraveSearchApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [showBraveSearchKey, setShowBraveSearchKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [connection, setConnection] = useState<{ status: "idle" | "testing" | "success" | "error"; text: string }>({ status: "idle", text: "" });
  const [preview, setPreview] = useState<{ dataUrl: string; maskCount: number } | null>(null);

  useEffect(() => {
    let active = true;
    void sendMessage({ type: "GET_SETTINGS" }).then((raw) => {
      const parsed = SettingsResponseSchema.safeParse(raw);
      if (active && parsed.success) setSettings(parsed.data);
      if (active) setLoaded(true);
    }).catch(() => {
      if (active) {
        setNotice("Could not load saved settings.");
        setLoaded(true);
      }
    });
    return () => { active = false; };
  }, []);

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setNotice(null);
    try {
      const result = await sendMessage({
        type: "SAVE_SETTINGS",
        settings: { provider: settings.provider, model: settings.model, apiKey, braveSearchApiKey, rememberKey: settings.rememberKey, clearKey: false, clearBraveSearchKey: false, enableVisualPerception: settings.enableVisualPerception, enableLocalOcrRedaction: settings.enableLocalOcrRedaction },
      });
      const parsed = SettingsResponseSchema.parse(result);
      setSettings(parsed);
      setApiKey("");
      setBraveSearchApiKey("");
      setNotice("Settings saved on this device.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save settings.");
    } finally {
      setBusy(false);
    }
  };

  const clearKey = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await sendMessage({
        type: "SAVE_SETTINGS",
        settings: { provider: settings.provider, model: settings.model, apiKey: "", braveSearchApiKey: "", rememberKey: false, clearKey: true, clearBraveSearchKey: false, enableVisualPerception: settings.enableVisualPerception, enableLocalOcrRedaction: settings.enableLocalOcrRedaction },
      });
      setSettings(SettingsResponseSchema.parse(result));
      setApiKey("");
      setConnection({ status: "idle", text: "" });
      setNotice("Saved API key cleared.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not clear the key.");
    } finally {
      setBusy(false);
    }
  };

  const clearBraveKey = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await sendMessage({ type: "SAVE_SETTINGS", settings: { provider: settings.provider, model: settings.model, apiKey: "", braveSearchApiKey: "", rememberKey: settings.rememberKey, clearKey: false, clearBraveSearchKey: true, enableVisualPerception: settings.enableVisualPerception, enableLocalOcrRedaction: settings.enableLocalOcrRedaction } });
      setSettings(SettingsResponseSchema.parse(result));
      setBraveSearchApiKey("");
      setNotice("Brave Search API key cleared.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not clear the Brave Search key.");
    } finally {
      setBusy(false);
    }
  };

  const testConnection = async () => {
    setBusy(true);
    setConnection({ status: "testing", text: "Checking OpenRouter…" });
    try {
      const raw = await sendMessage({ type: "TEST_PROVIDER_CONNECTION", provider: settings.provider, model: settings.model, apiKey: apiKey.trim() });
      const result = z.object({ success: z.boolean(), latencyMs: z.number().nonnegative(), error: z.string().optional() }).parse(raw);
      if (!result.success) throw new Error(result.error ?? "OpenRouter connection failed.");
      setConnection({ status: "success", text: `OpenRouter connected in ${result.latencyMs} ms.` });
    } catch (error) {
      setConnection({ status: "error", text: error instanceof Error ? error.message : "OpenRouter connection failed." });
    } finally {
      setBusy(false);
    }
  };

  const capturePreview = async () => {
    setBusy(true);
    setPreview(null);
    setNotice(null);
    try {
      const raw = await sendMessage({ type: "CAPTURE_REDACTED_PREVIEW" });
      const result = z.object({ dataUrl: z.string().startsWith("data:image/png;base64,"), metadata: z.object({ isMasked: z.literal(true), maskCount: z.number().int().nonnegative() }) }).parse(raw);
      setPreview({ dataUrl: result.dataUrl, maskCount: result.metadata.maskCount });
      setNotice("Local OCR and bitmap mask verification succeeded. This preview stays in the extension and is not sent to a provider.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "The local redaction preview could not be verified; the image was discarded.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="flex-1 overflow-y-auto px-5 py-5">
      <button className="text-sm font-medium text-accent hover:underline" onClick={onBack}>← Back to tasks</button>
      <h2 className="mt-5 text-lg font-semibold text-ink">Provider settings</h2>
      <p className="mt-1 text-sm leading-5 text-muted">Your API key is sent directly to the provider. Atlas does not route it through the local companion.</p>
      <form className="mt-6 space-y-5" onSubmit={save}>
        <section className="space-y-3 rounded-xl border border-line bg-white p-3">
          <h3 className="text-sm font-semibold text-ink">Visual perception & privacy</h3>
          <label className="flex cursor-pointer items-start gap-3">
            <input className="mt-1 accent-accent" type="checkbox" checked={settings.enableVisualPerception} onChange={(event) => setSettings({ ...settings, enableVisualPerception: event.target.checked })} />
            <span><span className="block text-sm font-medium text-ink">Allow screenshot perception</span><span className="mt-1 block text-xs leading-5 text-muted">Off by default. Captures only start when you click the local preview button.</span></span>
          </label>
          <label className="flex cursor-pointer items-start gap-3">
            <input className="mt-1 accent-accent" type="checkbox" checked={settings.enableLocalOcrRedaction} onChange={(event) => setSettings({ ...settings, enableLocalOcrRedaction: event.target.checked })} />
            <span><span className="block text-sm font-medium text-ink">Require local OCR and bitmap redaction</span><span className="mt-1 block text-xs leading-5 text-muted">Required for image processing. If OCR or mask verification fails, Atlas discards the image and stays in DOM-only mode.</span></span>
          </label>
          <div>
            <span className="text-xs font-medium text-ink">Restricted sites</span>
            <div className="mt-1 flex flex-wrap gap-1">{settings.restrictedDomains.map((domain) => <span key={domain} className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[10px] text-muted">{domain}</span>)}</div>
          </div>
          <button className="button button-secondary w-full" type="button" onClick={() => void capturePreview()} disabled={busy || !loaded || !settings.enableVisualPerception || !settings.enableLocalOcrRedaction}>Capture and verify local preview</button>
          <p className="text-[11px] leading-4 text-muted">OCR runs with bundled on-device assets. Uncertain OCR, blocked sites, and redaction errors discard the entire image. Captures are not stored.</p>
        </section>
        <div>
          <label className="field-label" htmlFor="provider">Provider</label>
          <select id="provider" className="field" value={settings.provider} onChange={(event) => setSettings({ ...settings, provider: event.target.value as SettingsResponse["provider"] })}>
            <option value="openrouter">OpenRouter</option>
            <option value="openai" disabled>OpenAI (coming later)</option>
            <option value="anthropic" disabled>Anthropic (coming later)</option>
          </select>
        </div>
        <div>
          <label className="field-label" htmlFor="model">Model ID</label>
          <input id="model" className="field" value={settings.model} onChange={(event) => setSettings({ ...settings, model: event.target.value })} required maxLength={200} />
        </div>
        <div>
          <label className="field-label" htmlFor="api-key">API key</label>
          <div className="relative">
            <input
              id="api-key"
              className="field pr-16"
              type={showKey ? "text" : "password"}
              value={apiKey}
              onChange={(event) => setApiKey(event.target.value.slice(0, 500))}
              placeholder={settings.hasApiKey ? "Saved key is protected" : "Paste provider API key"}
              autoComplete="off"
              spellCheck={false}
              maxLength={500}
            />
            <button className="absolute inset-y-0 right-3 text-xs font-medium text-muted" type="button" onClick={() => setShowKey((value) => !value)} aria-pressed={showKey}>
              {showKey ? "Hide" : "Show"}
            </button>
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="brave-search-key">Brave Search API key</label>
          <div className="relative">
            <input id="brave-search-key" className="field pr-16" type={showBraveSearchKey ? "text" : "password"} value={braveSearchApiKey} onChange={(event) => setBraveSearchApiKey(event.target.value.slice(0, 500))} placeholder={settings.hasBraveSearchApiKey ? "Saved key is protected" : "Optional; used only when you search"} autoComplete="off" spellCheck={false} maxLength={500} />
            <button className="absolute inset-y-0 right-3 text-xs font-medium text-muted" type="button" onClick={() => setShowBraveSearchKey((value) => !value)} aria-pressed={showBraveSearchKey}>{showBraveSearchKey ? "Hide" : "Show"}</button>
          </div>
          <p className="mt-1 text-[11px] leading-4 text-muted">Atlas sends your query and this key directly to Brave only after you click Search.</p>
        </div>
        <label className="flex cursor-pointer items-start gap-3 rounded-xl border border-line bg-white p-3">
          <input className="mt-1 accent-accent" type="checkbox" checked={settings.rememberKey} onChange={(event) => setSettings({ ...settings, rememberKey: event.target.checked })} />
          <span><span className="block text-sm font-medium text-ink">Remember key on this device</span><span className="mt-1 block text-xs leading-5 text-muted">When off, Atlas keeps the key only for this browser session.</span></span>
        </label>
        <div className="flex gap-2">
          <button className="button button-secondary" type="button" onClick={() => void testConnection()} disabled={busy || !loaded || (!settings.hasApiKey && !apiKey.trim())}>{connection.status === "testing" ? "Testing…" : "Test connection"}</button>
          <button className="button button-primary flex-1" type="submit" disabled={busy || !loaded}>{busy ? "Saving…" : "Save settings"}</button>
          <button className="button button-secondary" type="button" onClick={() => void clearKey()} disabled={busy || !loaded || !settings.hasApiKey}>Clear key</button>
        </div>
        <button className="button button-secondary w-full" type="button" onClick={() => void clearBraveKey()} disabled={busy || !loaded || !settings.hasBraveSearchApiKey}>Clear Brave Search key</button>
      </form>
      {connection.text && <p className={`mt-4 rounded-lg px-3 py-2 text-sm ${connection.status === "success" ? "bg-green-50 text-green-800" : connection.status === "error" ? "bg-red-50 text-red-800" : "bg-blue-50 text-blue-800"}`} role="status">{connection.text}</p>}
      {notice && <p className="mt-4 rounded-lg bg-blue-50 px-3 py-2 text-sm text-blue-800" role="status">{notice}</p>}
      {preview && <figure className="mt-4 rounded-xl border border-line bg-white p-3"><img className="max-h-80 w-full rounded object-contain" src={preview.dataUrl} alt="Locally OCR-scanned screenshot with opaque privacy masks" /><figcaption className="mt-2 text-xs text-muted">Redaction preview · {preview.maskCount} merged mask{preview.maskCount === 1 ? "" : "s"} burned into the image</figcaption></figure>}
      <p className="mt-6 text-xs leading-5 text-muted">Keys stay in trusted extension storage and are never exposed to webpages or content scripts.</p>
    </section>
  );
}
