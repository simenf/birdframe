import { FormEvent, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, getApiKey, setApiKey, type ApiKey, type ApiKeyCreated, type AtlasBird, type AuthSession, type AvianVisitorsBundle, type Detection, type Display, type Health, type LogEntry, type RecentBird, type User } from "./api";

const settingsSections = {
  appearance: "Appearance", source: "Station & detection", frame: "Frame & schedule",
  library: "Artwork library", access: "Connections & access", activity: "Activity",
} as const;
type SettingsSection = keyof typeof settingsSections;
function currentRoute() { return window.location.hash.slice(1) || "today"; }
type Step = "location" | "source" | "tv" | "artwork" | "assets";
const steps: Array<{ id: Step; icon: string; label: string }> = [
  { id: "location", icon: "◎", label: "Location" }, { id: "source", icon: "♬", label: "Detection" },
  { id: "tv", icon: "▣", label: "TV & display" },
  { id: "artwork", icon: "✳", label: "Artwork" }, { id: "assets", icon: "▤", label: "Assets" },
];
const defaults = { label: "", latitude: "", longitude: "", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, language: "no", source: "birdweather-public", birdweatherToken: "", birdweatherPublicStationId: "", birdnetUrl: "http://birdnet-go:8080", confidenceThreshold: "0.8", tvIp: "", tvName: "", tvMac: "", displayMode: "collage", collageWindow: "24h", tvAutoUpdate: true, wakeTv: false, quietStart: "", quietEnd: "", refreshMinutes: "5", openrouterApiKey: "", openrouterModel: "", generationPrompt: "kachoe", promptAddendum: "", paperTone: "#f2e4c9", fontTone: "#4a3929", palette: "earthy", density: "standard", collageStyle: "classic", labels: false, handwrittenNames: false, scriptSize: "medium", catalogUrl: "", assetPacks: [] as string[], assetVariant: "illustrations" };
type Settings = typeof defaults;
const DEFAULT_ARTWORK_CATALOG_URL = "https://avianassets.simenf.com/catalog.json";

function useRemoteData() {
  const [health, setHealth] = useState<Health>({ status: "starting", version: "", composition_revision: null }); const [display, setDisplay] = useState<Display>({}); const [birds, setBirds] = useState<RecentBird[]>([]); const [error, setError] = useState("");
  const refresh = async () => {
    try {
      setHealth(await api.health());
      if (!getApiKey()) return;
      const recent = await api.birds();
      setBirds(recent);
      try {
        setDisplay(await api.display());
        setError("");
      } catch {
        setDisplay({});
        setError("Display preview unavailable. Check the station’s display access settings.");
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) setApiKey("");
      setError("Could not refresh the station. Check the connection and try again.");
    }
  };
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 30000); return () => window.clearInterval(timer); }, []);
  return { health, display, birds, error, refresh };
}

export function App() {
  const [route, setRoute] = useState(currentRoute);
  const data = useRemoteData();
  const [station, setStation] = useState("");
  const [page, subpage] = route.split("/");
  const section: SettingsSection = Object.hasOwn(settingsSections, subpage || "") ? subpage as SettingsSection : "appearance";
  useEffect(() => {
    const navigate = () => { setRoute(currentRoute()); window.scrollTo(0, 0); };
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  const [theme, setTheme] = useState<"system" | "light" | "dark">(() => {
    try { const saved = localStorage.getItem("birdframe_theme"); return saved === "light" || saved === "dark" ? saved : "system"; } catch { return "system"; }
  });
  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => { document.documentElement.dataset.theme = theme === "system" ? (media.matches ? "dark" : "light") : theme; };
    apply();
    media.addEventListener("change", apply);
    try { localStorage.setItem("birdframe_theme", theme); } catch { /* browser storage unavailable */ }
    return () => media.removeEventListener("change", apply);
  }, [theme]);
  const [session, setSession] = useState<{ username: string; is_admin: boolean } | null>(null);
  const [authChecking, setAuthChecking] = useState(!!getApiKey());

  useEffect(() => {
    if (!getApiKey()) { setAuthChecking(false); return; }
    api.me().then(setSession).catch(() => setApiKey("")).finally(() => setAuthChecking(false));
  }, []);
  const configured = data.health.status === "ok" && !data.health.needs_setup;
  useEffect(() => {
    if (session) void api.settings().then(raw => setStation(String(raw.location_label || ""))).catch(() => undefined);
  }, [session, configured]);
  if (authChecking) return <div className="auth-shell"><p className="help-text">Checking session…</p></div>;
  if (!getApiKey()) return <div className="auth-shell">{data.error && <div className="offline-note"><span>◌</span>{data.error}</div>}<AuthScreen needsAdmin={data.health.needs_admin} onAuthed={(s) => { setApiKey(s.api_key); setSession({ username: s.username, is_admin: s.is_admin }); void data.refresh(); }} /></div>;
  const logout = async () => { try { await api.logout(); } catch { /* key already invalid */ } setApiKey(""); setSession(null); };
  const firstRun = data.health.status === "ok" && !configured;
  const access = <>
    <DisplayConnection />
    <AccountPage user={session || { username: "", is_admin: false }} />
    <div className="journal-actions"><label>Web appearance <select value={theme} onChange={e => setTheme(e.target.value as typeof theme)}>
      <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
    </select></label><button className="button ghost" onClick={logout}>Sign out</button></div>
  </>;
  return <div className="journal-app">
    <header className="journal-header"><a className="wordmark" href="#today">BirdFrame</a>
      <nav aria-label="Main navigation">{[["today","Today"],["atlas","Bird atlas"],["settings","Settings"]].map(([id,label]) =>
        <a key={id} aria-current={(page === id || id === "today" && page === "history") ? "page" : undefined} href={id === "settings" ? "#settings/appearance" : "#"+id}>{label}</a>)}</nav>
      <span className="station-name">{station || "Bird station"}</span>
    </header>
    <main className="journal-main">{data.error && <p role="alert">{data.error}</p>}
      {firstRun ? <Setup configured={false} onComplete={() => { void data.refresh(); window.location.hash = "today"; }} />
        : page === "atlas" ? <BirdsPage initialSpecies={subpage} />
        : page === "history" ? <><a href="#today">← Today</a><h1>Detection history</h1><StatsPage /></>
        : page === "settings" ? <><h1>Settings</h1><p className="subtitle">{station || "Bird station"}</p>
          <div className="settings-spread"><nav className="section-nav" aria-label="Settings sections">
            {Object.entries(settingsSections).map(([id,label]) => <a key={id} aria-current={id===section?"page":undefined} href={"#settings/"+id}>{label}</a>)}
          </nav><div className="settings-editor"><h2>{section==="appearance"?"Frame appearance":settingsSections[section]}</h2>
            {section === "access" ? access : section === "activity" ? <LogsPage /> : <StationEditor key={section} section={section} onSaved={raw => {setStation(String(raw.location_label || "")); void data.refresh();}} />}
          </div></div></> : <Dashboard {...data} />}
    </main>
  </div>;
}

function Dashboard({ health, display, birds, refresh }: ReturnType<typeof useRemoteData>) {
  const [busy, setBusy] = useState(false); const [tvJob, setTvJob] = useState<number | null>(null); const [tvNotice, setTvNotice] = useState("");
  const trigger = async (kind: "refresh" | "push") => { setBusy(true); try { if (kind === "refresh") { await api.refresh(); await refresh(); } else { const job = await api.pushTv(); setTvJob(job.id); setTvNotice("Sending artwork to TV…"); } } catch (err) { setTvNotice(err instanceof ApiError ? err.message : "Could not update artwork."); } finally { setBusy(false); } };
  useEffect(() => { if (tvJob == null) return; let alive = true; const poll = async () => { try { const jobs = await api.jobs(); const job = jobs.find((item) => item.id === tvJob); if (!job || !alive) return; if (job.status === "completed") { setTvNotice("Artwork sent to TV."); setTvJob(null); } else if (job.status === "failed") { setTvNotice(`TV push failed: ${job.error || "unknown error"}`); setTvJob(null); } } catch { /* keep polling */ } }; void poll(); const timer = window.setInterval(() => void poll(), 2000); return () => { alive = false; window.clearInterval(timer); }; }, [tvJob]);
  const recent = [...birds].sort((a,b) => Date.parse(b.latest_at) - Date.parse(a.latest_at));
  const state = health.source?.state;
  const [weeklySpecies, setWeeklySpecies] = useState<number | null>(null);
  useEffect(() => {
    let active = true;
    api.detections(168).then(rows => {
      if (active) setWeeklySpecies(new Set(rows.map(row => row.scientific_name || row.common_name)).size);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [display.revision]);
  return <>
    <div className="journal-title"><div><h1>Today in the garden</h1><p className="subtitle">
      {new Date().toLocaleDateString(undefined,{weekday:"long",day:"numeric",month:"long"})}
      {recent[0] && <> · Latest visitor: {recent[0].common_name}</>}</p></div>
      <a className="source-state" href="#settings/source">{state ? "Source " + state : "Check detection source"}</a>
    </div>
    <div className="today-spread"><section>
      <div className="frame-preview">{display.image_url ? <img src={display.image_url} alt="Latest station composition" /> : <WaitingArtwork />}</div>
      <div className="caption"><strong>{display.mode === "latest_visitor" ? "Latest visitor" : display.mode === "journal" ? "Field journal" : "Garden collage"}</strong>
        <small>{display.tv_confirmed ? "Delivery to Frame confirmed" : "Preview · delivery unconfirmed"}</small></div>
      <div className="journal-actions"><a href="#settings/appearance">Change appearance</a>
        <details><summary>Display actions</summary><div className="journal-actions">
          <a href="/api/v1/display/current.jpg" target="_blank">Open image</a>
          <button className="button ghost" disabled={busy} onClick={() => void trigger("refresh")}>Refresh composition</button>
          <button className="button ghost" disabled={busy || tvJob !== null} onClick={() => void trigger("push")}>Send to Frame</button>
        </div></details></div>
      {tvNotice && <p role="status">{tvNotice}</p>}
    </section><aside><h2>Recent visitors</h2>{recent.length ? recent.slice(0,4).map(bird =>
      <a className="visitor-link" key={bird.scientific_name || bird.common_name} href={"#atlas/"+encodeURIComponent(bird.scientific_name || bird.common_name)}><BirdRow bird={bird} /></a>)
      : <p>{state === "connected" || state === "receiving" ? "Listening for the first visitor." : "No recent visitors."}</p>}
      <a href="#atlas">Open bird atlas →</a></aside></div>
    <div className="history-strip"><div><h2>This week</h2><small>{weeklySpecies === null ? "Detection history" : weeklySpecies + " species heard at the station"}</small></div><a href="#history">View history →</a></div>
  </>;
}
function localDayKey(date: Date) { return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`; }
function StatsPage() {
  const [detections, setDetections] = useState<Detection[]>([]); const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  useEffect(() => { let live = true; const load = async () => { try { const rows = await api.detections(168); if (live) { setDetections(rows); setError(""); } } catch { if (live) setError("Could not load detection statistics."); } finally { if (live) setLoading(false); } }; void load(); const timer = window.setInterval(() => void load(), 60000); return () => { live = false; window.clearInterval(timer); }; }, []);
  const days = useMemo(() => {
    const buckets = new Map<string, number>();
    for (let offset = 6; offset >= 0; offset--) { const date = new Date(); date.setHours(0, 0, 0, 0); date.setDate(date.getDate() - offset); buckets.set(localDayKey(date), 0); }
    detections.forEach((row) => { const key = localDayKey(new Date(row.detected_at)); if (buckets.has(key)) buckets.set(key, (buckets.get(key) || 0) + 1); });
    return Array.from(buckets, ([key, count]) => ({ key, count, label: new Date(`${key}T12:00:00`).toLocaleDateString(undefined, { weekday: "short" }) }));
  }, [detections]);
  const species = useMemo(() => {
    const counts = new Map<string, { name: string; scientific: string; count: number }>();
    detections.forEach((row) => { const key = row.scientific_name || row.common_name; const item = counts.get(key) || { name: row.common_name, scientific: row.scientific_name || "", count: 0 }; item.count++; counts.set(key, item); });
    return Array.from(counts.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [detections]);
  const total = detections.length; const maxDay = Math.max(1, ...days.map((day) => day.count)); const maxSpecies = Math.max(1, ...species.map((bird) => bird.count));
  return <section className="stats-page"><div className="stats-intro"><p className="eyebrow">LAST 7 DAYS</p><h2>What’s been visiting?</h2><p>Detection activity and the species you’ve heard most this week.</p></div>{error && <p className="form-notice">{error}</p>}<div className="stats-summary"><article className="stat-tile"><span>Detections</span><strong>{loading ? "…" : total}</strong><small>in the last seven days</small></article><article className="stat-tile"><span>Species</span><strong>{loading ? "…" : species.length}</strong><small>recorded this week</small></article><article className="stat-tile"><span>Most frequent</span><strong>{loading ? "…" : species[0]?.name || "—"}</strong><small>{species[0] ? `${species[0].count} detections` : "No detections yet"}</small></article></div><div className="stats-panels"><article className="panel stats-chart"><div className="panel-heading"><div><p className="eyebrow">ACTIVITY</p><h2>Detections by day</h2></div><span className="muted">7 days</span></div><div className="week-chart" role="img" aria-label="Detection counts by day for the last seven days">{days.map((day) => <div className="day-column" key={day.key} title={`${day.count} detections`}><span className="day-value">{day.count || ""}</span><div className="bar-track"><span style={{ height: `${Math.max(day.count ? 7 : 0, day.count / maxDay * 100)}%` }} /></div><small>{day.label}</small></div>)}</div></article><article className="panel stats-chart"><div className="panel-heading"><div><p className="eyebrow">SPECIES</p><h2>Most heard</h2></div></div>{species.length ? <div className="rank-list">{species.slice(0,8).map((bird, index) => <div className="rank-row" key={bird.scientific || bird.name}><span className="rank-number">{String(index + 1).padStart(2, "0")}</span><div className="rank-copy"><strong>{bird.name}</strong><small>{bird.scientific || ""}</small><span className="rank-track"><i style={{ width: `${bird.count / maxSpecies * 100}%` }} /></span></div><b>{bird.count}</b></div>)}</div> : <EmptyState icon="▥" title={loading ? "Loading activity" : "No detections yet"} description="Your weekly summary will appear as BirdFrame hears birds." />}</article></div></section>;
}
function BirdRow({ bird, compact = false, action }: { bird: RecentBird; compact?: boolean; action?: ReactNode }) { const when = useMemo(() => new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(bird.latest_at)), [bird.latest_at]); return <div className={`detection bird-row ${compact ? "compact" : ""}`}><img className="bird-thumb bird-image" src={bird.image_url} alt="" /><div><strong>{bird.common_name}</strong><p><em>{bird.scientific_name || "Unidentified species"}</em></p></div><div className="detection-meta"><strong>{bird.count} {bird.count === 1 ? "detection" : "detections"}</strong><span>{when}</span></div>{action}</div> }
function useObservedBirds(revision = 0) {
  const [birds, setBirds] = useState<AtlasBird[] | null>(null);
  const [loadError, setLoadError] = useState("");
  useEffect(() => {
    let live = true;
    let timer: number;
    async function load() {
      try {
        const records = await api.observedBirds();
        if (live) { setBirds(records); setLoadError(""); }
      } catch {
        if (live) setLoadError("Could not load detected birds.");
      } finally {
        if (live) timer = window.setTimeout(load, 30000);
      }
    }
    void load();
    return () => { live = false; window.clearTimeout(timer); };
  }, [revision]);
  return { birds, loadError };
}

function BirdsPage({ initialSpecies }: { initialSpecies?: string }) {
  const selected = initialSpecies;
  const selectBird = (key: string) => { window.location.hash = "atlas/" + encodeURIComponent(key); };
  const [revision, setRevision] = useState(0);
  const { birds, loadError } = useObservedBirds(revision);
  const [missingOnly, setMissingOnly] = useState(false);
  const [order, setOrder] = useState("most");
  const [style, setStyle] = useState<"stamps" | "cutouts">(() => { try { return localStorage.getItem("birdframe_atlas_style") === "cutouts" ? "cutouts" : "stamps"; } catch { return "stamps"; } });
  const [pending, setPending] = useState<Record<string, "busy" | number>>({});
  const [notice, setNotice] = useState("");
  const chooseStyle = (value: "stamps" | "cutouts") => { setStyle(value); try { localStorage.setItem("birdframe_atlas_style", value); } catch { /* browser storage unavailable */ } };
  const generate = async (bird: AtlasBird) => {
    const key = bird.scientific_name || bird.common_name;
    setPending((current) => ({ ...current, [key]: "busy" }));
    setNotice("");
    try {
      const job = await api.generateArt({ species: [{ common_name: bird.common_name, scientific_name: bird.scientific_name }], poses: "both" });
      setPending((current) => ({ ...current, [key]: job.id }));
    } catch (err) {
      setNotice(`Could not start artwork for ${bird.common_name}: ${err instanceof ApiError ? err.message : "check the OpenRouter setup in Settings."}`);
      setPending((current) => { const next = { ...current }; delete next[key]; return next; });
    }
  };
  useEffect(() => {
    if (!Object.values(pending).some(id => typeof id === "number")) return;
    let active = true;
    const poll = async () => {
      try {
        const jobs = await api.jobs();
        if (!active) return;
        const finished = Object.entries(pending).filter(([,id]) => jobs.some(job => job.id === id && ["completed","failed"].includes(job.status)));
        if (!finished.length) return;
        const messages = finished.map(([name,id]) => {
          const job = jobs.find(item => item.id === id);
          return job?.status === "failed" ? name + ": " + (job.error || "Generation failed. Try again.") : "Artwork ready for " + name + ".";
        });
        setNotice(messages.join(" "));
        setPending(current => {
          const next = {...current};
          for (const [name,id] of finished) if (next[name] === id) delete next[name];
          return next;
        });
        setRevision(previous => previous + 1);
      } catch { /* Retry while the Atlas is open. */ }
    };
    void poll();
    const timer = window.setInterval(poll, 3000);
    return () => { active = false; window.clearInterval(timer); };
  }, [pending]);
  const missing = birds?.filter((bird) => !bird.has_artwork) ?? [];
  const visible = [...(missingOnly ? missing : birds ?? [])].sort((a, b) => {
    const byCount = order === "most" ? b.detections - a.detections : order === "fewest" ? a.detections - b.detections : 0;
    return byCount || a.common_name.localeCompare(b.common_name) || a.scientific_name.localeCompare(b.scientific_name);
  });

  const detail = birds?.find(bird => encodeURIComponent(bird.scientific_name || bird.common_name) === selected);
  return <section className="birds-page">
    <div className="panel-heading"><div><h1>Bird atlas</h1><p className="subtitle">The species your station has heard.</p></div>
      <div className="segmented atlas-switch" role="group" aria-label="Atlas display style">
        <button type="button" className={style === "stamps" ? "selected" : ""} aria-pressed={style === "stamps"} onClick={() => chooseStyle("stamps")}>Stamps</button>
        <button type="button" className={style === "cutouts" ? "selected" : ""} aria-pressed={style === "cutouts"} onClick={() => chooseStyle("cutouts")}>Cutouts</button>
      </div>
    </div>
    <div className="atlas-filters">
      <div className="segmented" role="group" aria-label="Filter detected species">
        <button type="button" className={!missingOnly ? "selected" : ""} aria-pressed={!missingOnly} onClick={() => setMissingOnly(false)}>All detected{birds && ` (${birds.length})`}</button>
        <button type="button" className={missingOnly ? "selected" : ""} aria-pressed={missingOnly} onClick={() => setMissingOnly(true)}>Missing artwork{birds && ` (${missing.length})`}</button>
      </div>
      <label className="theme-control">Sort by <select value={order} onChange={(event) => setOrder(event.target.value)}>
        <option value="most">Most detected</option><option value="fewest">Fewest detections</option><option value="name">Name A–Z</option>
      </select></label>
    </div>
    {detail && <section className="bird-detail"><a href="#atlas">Close details</a><h2>{detail.common_name}</h2>
      <i>{detail.scientific_name}</i><p>{detail.detections} detections · {detail.has_artwork ? "Artwork available" : "Missing artwork"}</p>
      {!detail.has_artwork && <button className="button ghost" disabled={!!pending[detail.scientific_name || detail.common_name]} onClick={() => void generate(detail)}>{pending[detail.scientific_name || detail.common_name] ? "Queued…" : "Generate artwork"}</button>} <a href="#settings/library">Browse artwork packs</a>
      {notice && <p className="form-notice" role="status">{notice}</p>}
    </section>}
    {loadError && <p className="form-notice">{loadError}</p>}
    {visible.length > 0 && <div className={style === "cutouts" ? "atlas-cutout-list" : "stamp-grid"}>
      {visible.map((bird) => {
        const key = bird.scientific_name || bird.common_name;
        const query = new URLSearchParams({ common_name: bird.common_name, scientific_name: bird.scientific_name, artwork: String(bird.has_artwork) });
        const image = !bird.has_artwork ? <span className="missing-specimen">Artwork missing</span> : <img loading="lazy" className="bird-image" src={`/api/v1/birds/image.png?${query}`} alt="" />;
        if (style === "cutouts") return <article className="atlas-cutout-row" key={key}>{image}
          <div><button className="species-name" onClick={() => selectBird(key)}>{bird.common_name}</button><p><em>{bird.scientific_name || "Unidentified species"}</em></p></div>
          <span>{bird.detections} {bird.detections === 1 ? "detection" : "detections"}</span>
        </article>;
        return <article className="bird-stamp" key={key}>
          <div className="stamp-image"><button className="specimen" aria-label={"View "+bird.common_name} onClick={() => selectBird(key)}>{image}</button></div>

          <button className="species-name" onClick={() => selectBird(key)}>{bird.common_name}</button><em>{bird.scientific_name || ""}</em>
          <small>{bird.detections} {bird.detections === 1 ? "detection" : "detections"}</small>
        </article>;
      })}
    </div>}
    {!loadError && !birds && <EmptyState icon="♧" title="Loading atlas" description="Gathering your recorded species." />}
    {birds?.length === 0 && <EmptyState icon="♬" title="No detections yet" description="Species will appear here as BirdFrame hears birds." />}
    {!!birds?.length && missingOnly && !missing.length && <p>All detected species have artwork.</p>}
    {notice && !detail && <p role="status" className="form-notice">{notice}</p>}
  </section>;
}
function EmptyState({ icon, title, description }: { icon: string; title: string; description: string }) { return <div className="empty"><div>{icon}</div><strong>{title}</strong><p>{description}</p></div> }
function WaitingArtwork() { return <div className="waiting-art"><span className="sun"></span><span className="bird bird-one">⌁</span><span className="bird bird-two">⌁</span><p>Your first birds will gather here</p></div> }

function AuthScreen({ needsAdmin, onAuthed }: { needsAdmin?: boolean; onAuthed: (s: AuthSession) => void }) {
  const [username, setUsername] = useState(""); const [password, setPassword] = useState(""); const [error, setError] = useState(""); const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => { e.preventDefault(); setError(""); if (username.trim().length < 3) { setError("Username must be at least 3 characters."); return; } if (password.length < 8) { setError("Password must be at least 8 characters."); return; } setBusy(true); try { onAuthed(needsAdmin ? await api.bootstrap(username.trim(), password) : await api.login(username.trim(), password)); } catch (err) { setError(err instanceof ApiError ? err.message : "Could not reach the BirdFrame API."); setBusy(false); } };
  return <form className="setup-panel auth-panel" onSubmit={submit}><div className="step-title"><span>✦</span><div><p className="eyebrow">{needsAdmin ? "FIRST RUN" : "SIGN IN"}</p><h2>{needsAdmin ? "Create your admin account" : "Welcome back"}</h2></div></div><div className="form-grid"><Field label="Username"><input value={username} autoComplete="username" autoFocus onChange={(e) => setUsername(e.target.value)} /></Field><Field label="Password"><input type="password" value={password} autoComplete="current-password" onChange={(e) => setPassword(e.target.value)} /></Field></div>{error && <p className="form-notice">{error}</p>}<div className="setup-actions"><div></div><button className="button primary" disabled={busy}>{busy ? "Working…" : needsAdmin ? "Create admin account" : "Sign in"}</button></div><p className="help-text">{needsAdmin ? "This is the first account on this BirdFrame — it becomes the administrator and can invite other users." : "Sign in with the account an administrator created for you."}</p></form>;
}

function Setup({ configured, onComplete }: { configured: boolean; onComplete: () => void }) { const [step, setStep] = useState<Step>("location"); const [form, setForm] = useState<Settings>(defaults); const [saving, setSaving] = useState(false); const [notice, setNotice] = useState(""); const current = steps.findIndex((s) => s.id === step);
  // The setup guide is also used after first-run. Hydrating it prevents a
  // later visit from presenting defaults that could overwrite saved settings.
  useEffect(() => { void api.settings().then((raw) => setForm(fromApiSettings(raw))).catch(() => undefined); }, []);
  const update = (key: keyof Settings, value: string | boolean | string[]) => setForm((old) => ({ ...old, [key]: value }));
  const next = async () => { const locationError = validateLocation(form); if (locationError && (step === "location" || configured || current === steps.length - 1)) { setNotice(locationError); if (step !== "location") setStep("location"); return; } if (!configured && current < steps.length - 1) { setStep(steps[current + 1].id); return; } setSaving(true); try { await api.saveSettings(toPayload(form)); setNotice(configured ? "Changes saved and applied." : "Your BirdFrame is ready. It will keep watching for visitors."); } catch (err) { setNotice(err instanceof ApiError ? `Could not save settings: ${err.message}` : "Could not save settings — is the BirdFrame service reachable?"); } finally { setSaving(false); } };
  return <div className="setup"><div className="setup-intro"><p className="eyebrow">{configured ? "SETUP" : "FIRST-RUN SETUP"}</p><h2>{configured ? "Tune your BirdFrame." : "Connect BirdFrame to your backyard."}</h2><p>Source, TV, artwork style, asset packs, and display rhythm all live in this guide. Changes are saved when you finish (or with Save on an already-configured frame).</p></div><div className="stepper">{steps.map((item, i) => <button key={item.id} className={item.id === step ? "current" : i < current ? "complete" : ""} onClick={() => setStep(item.id)}><span>{i < current ? "✓" : item.icon}</span>{item.label}</button>)}</div><article className="setup-panel"><div className="step-title"><span>0{current + 1}</span><div><p className="eyebrow">{steps[current].label}</p><h2>{stepTitle(step, form.source)}</h2></div></div>{step === "location" && <LocationForm form={form} update={update} />}{step === "source" && <SourceForm form={form} update={update} />}{step === "tv" && <><TvForm form={form} update={update} /><DisplayForm form={form} update={update} /></>}{step === "artwork" && <ArtworkForm form={form} update={update} />}{step === "assets" && <AssetStep form={form} update={update} />}<div className="setup-actions"><button className="button ghost" disabled={current === 0} onClick={() => setStep(steps[current - 1].id)}>← Back</button><div>{notice && <span className="form-notice">{notice}</span>}<button className="button primary" disabled={saving} onClick={() => void next()}>{saving ? "Saving…" : configured ? "Save" : current === steps.length - 1 ? "Finish setup" : "Continue →"}</button></div></div>{notice && !configured && current === steps.length - 1 && <button className="text-button finish" onClick={onComplete}>Go to dashboard →</button>}</article></div> }
function Field({ label, hint, badge, children }: { label: string; hint?: string; badge?: ReactNode; children: ReactNode }) { return <label className="field"><span>{label}{badge}</span>{children}{hint && <small>{hint}</small>}</label> }
function LocationForm({ form, update }: { form: Settings; update: (k: keyof Settings, v: string | boolean | string[]) => void }) { return <div className="form-grid"><Field label="Place name" hint="Optional label shown in BirdFrame, for example Oslo, Norway."><input maxLength={200} value={form.label} placeholder="e.g. Oslo, Norway" onChange={(e) => update("label", e.target.value)} /></Field><Field label="Time zone" hint="Use an IANA time zone name, such as Europe/Oslo or America/New_York."><input required value={form.timezone} placeholder="Europe/Oslo" onChange={(e) => update("timezone", e.target.value)} /></Field><Field label="Latitude" hint="Decimal degrees from −90 to 90. Leave both coordinates blank to skip. Used for regional species filtering."><input type="number" min="-90" max="90" step="any" inputMode="decimal" value={form.latitude} placeholder="59.9139" onChange={(e) => update("latitude", e.target.value)} /></Field><Field label="Longitude" hint="Decimal degrees from −180 to 180. Enter this together with latitude."><input type="number" min="-180" max="180" step="any" inputMode="decimal" value={form.longitude} placeholder="10.7522" onChange={(e) => update("longitude", e.target.value)} /></Field><div className="privacy-note">⌂ <span><strong>Your location stays with BirdFrame.</strong> It is only shared with an occurrence provider if you choose one for regional artwork.</span></div></div> }
function validateLocation(form: Settings): string | null { const latitude = form.latitude.trim(); const longitude = form.longitude.trim(); if (!form.timezone.trim()) return "Enter a time zone, such as Europe/Oslo."; try { Intl.DateTimeFormat(undefined, { timeZone: form.timezone.trim() }); } catch { return "Enter a valid IANA time zone, such as Europe/Oslo or America/New_York."; } if (form.label.length > 200) return "Place name must be 200 characters or fewer."; if (Boolean(latitude) !== Boolean(longitude)) return "Enter both latitude and longitude, or leave both blank."; if (latitude && (!Number.isFinite(Number(latitude)) || Number(latitude) < -90 || Number(latitude) > 90)) return "Latitude must be a number from −90 to 90."; if (longitude && (!Number.isFinite(Number(longitude)) || Number(longitude) < -180 || Number(longitude) > 180)) return "Longitude must be a number from −180 to 180."; return null; }
function SourceForm({ form, update }: { form: Settings; update: (k: keyof Settings, v: string | boolean | string[]) => void }) {
  const [testing, setTesting] = useState(false);
  const [testMessage, setTestMessage] = useState("");
  const testBirdnet = async () => {
    setTesting(true); setTestMessage("");
    try {
      const result = await api.testSource({ source: "birdnet_go", url: form.birdnetUrl.trim() });
      setTestMessage(result.available ? `Connection successful${result.detail ? ` — ${result.detail}` : ""}.` : `Connection failed${result.detail ? ` — ${result.detail}` : "."}`);
    } catch (err) {
      setTestMessage(err instanceof ApiError ? err.message : "Could not test the BirdNET-Go API.");
    } finally { setTesting(false); }
  };
  return <><div className="choice-row"><button className={form.source === "birdweather-public" ? "choice selected" : "choice"} onClick={() => update("source", "birdweather-public")}><span>☁</span><strong>Public BirdWeather</strong><p>Read a public station by ID. No token or second container needed.</p></button><button className={form.source === "birdweather" ? "choice selected" : "choice"} onClick={() => update("source", "birdweather")}><span>⌁</span><strong>My BirdWeather station</strong><p>Use a private station token you own.</p></button><button className={form.source === "birdnet" ? "choice selected" : "choice"} onClick={() => update("source", "birdnet")}><span>♬</span><strong>Birdnet-GO or Birdframe Birdprovider</strong><p>Connect to the BirdNET-Go API or another BirdFrame-compatible provider.</p></button></div>{form.source === "birdweather-public" ? <Field label="Public station ID" hint="Enter the numeric ID from your station's BirdWeather page; no token is stored."><input type="number" min="1" inputMode="numeric" value={form.birdweatherPublicStationId} placeholder="e.g. 2502" onChange={(e) => update("birdweatherPublicStationId", e.target.value)} /></Field> : form.source === "birdweather" ? <Field label="Station token" hint="Saved encrypted; never shown again after saving."><input type="password" value={form.birdweatherToken} placeholder="Paste your BirdWeather station token" onChange={(e) => update("birdweatherToken", e.target.value)} /></Field> : <><Field label="Birdnet-GO or Birdframe Birdprovider address" hint="The API address BirdFrame will use for the detection stream."><input value={form.birdnetUrl} onChange={(e) => update("birdnetUrl", e.target.value)} /></Field><div className="button-row"><button type="button" className="button ghost" disabled={testing || !form.birdnetUrl.trim()} onClick={() => void testBirdnet()}>{testing ? "Testing…" : "Test connection"}</button>{testMessage && <span className="form-notice">{testMessage}</span>}</div><Field label="Minimum detection probability" hint="BirdNET-Go confidence from 0 to 1. A value of 0.80 means only detections at 80% or higher are shown in Detected birds and artwork; lower-confidence detections remain in history."><input type="number" min="0" max="1" step="0.01" inputMode="decimal" value={form.confidenceThreshold} onChange={(e) => update("confidenceThreshold", e.target.value)} /></Field></>}<p className="help-text">BirdFrame verifies the active source when it starts monitoring. You can revisit this setting at any time.</p></> }
function TvForm({ form, update }: { form: Settings; update: (k: keyof Settings, v: string | boolean | string[]) => void }) { return <><div className="tv-illustration">▣<span>Samsung<br />The Frame</span></div><div className="form-grid"><Field label="TV name"><input value={form.tvName} placeholder="Living room Frame" onChange={(e) => update("tvName", e.target.value)} /></Field><Field label="IP address"><input value={form.tvIp} placeholder="192.168.1.42" onChange={(e) => update("tvIp", e.target.value)} /></Field></div><p className="help-text">Save the address, then send test artwork. Approve the pairing request on your TV.</p></> }
function ArtworkPreview({form}: {form: Settings}) {
  const [preview, setPreview] = useState<{url: string; settings: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const settings = JSON.stringify(toPayload(form));
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview.url); }, [preview]);
  const render = async () => {
    setBusy(true);
    setError("");
    try {
      const image = await api.previewArtwork(JSON.parse(settings));
      setPreview({url: URL.createObjectURL(image), settings});
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Could not render the preview. Try again.");
    } finally { setBusy(false); }
  };
  return <section className="appearance-preview">
    <button type="button" className="button primary" disabled={busy} onClick={() => void render()}>{busy ? "Rendering…" : "Preview current selection"}</button>
    <p role="status">{error || (preview && preview.settings !== settings ? "Selections changed. Preview again to see the result." : "Renders your station’s birds using the current choices.")}</p>
    {preview && <img className="layout-preview" src={preview.url} alt="Rendered preview of your Frame artwork" />}
  </section>;
}

function PackPriority({packs, selected, onChange}: {
  packs: {id: string}[]; selected: string[]; onChange: (ids: string[]) => void;
}) {
  const ordered = selected.filter(id => id !== "all");
  return <fieldset className="pack-priority">
    <legend>Artwork pack priority</legend>
    <p>BirdFrame searches only the packs listed here, in order. Generated artwork takes precedence.</p>
    {!ordered.length && <p>No packs selected.</p>}
    <ol>{ordered.map((id,index) => <li key={id}>
      <span>{id}{!packs.some(pack => pack.id === id) ? " (unavailable)" : ""}</span>
      <div className="journal-actions">
        <button type="button" className="button ghost" disabled={index === 0} onClick={() => {
          const ids = [...ordered];
          [ids[index-1],ids[index]] = [ids[index],ids[index-1]];
          onChange(ids);
        }}>Move up</button>
        <button type="button" className="button ghost" disabled={index === ordered.length - 1} onClick={() => {
          const ids = [...ordered];
          [ids[index],ids[index+1]] = [ids[index+1],ids[index]];
          onChange(ids);
        }}>Move down</button>
        <button type="button" className="button ghost" onClick={() => onChange(ordered.filter(name => name !== id))}>Remove from order</button>
      </div>
    </li>)}</ol>
    <label>Add to priority list <select value="" onChange={e => onChange([...ordered, e.target.value])}>
      <option value="" disabled>Choose a pack</option>
      {packs.filter(pack => !ordered.includes(pack.id)).map(pack => <option key={pack.id}>{pack.id}</option>)}
    </select></label>
    {!packs.length && <p><a href="#settings/library">Browse artwork packs</a></p>}
  </fieldset>;
}

function ArtworkForm({ form, update }: { form: Settings; update: (k: keyof Settings, v: string | boolean | string[]) => void }) {
  const [packs, setPacks] = useState<Array<{ id: string; illustrations: number; sketches: number }>>([]);
  useEffect(() => { void api.packs().then(setPacks).catch(() => undefined); }, []);
  return <><ArtworkPreview form={form} /><div className="field layout-field"><span>Display layout</span><LayoutPicker selected={layoutId(form)} onSelect={(id) => applyLayout(form, id, update)} /><small>Choose a layout for the Frame.</small></div><div className="form-grid">{form.displayMode === "collage" && <Field label="Collage window"><select value={form.collageWindow} onChange={(e) => update("collageWindow", e.target.value)}>{!["1h", "12h", "24h", "7d"].includes(form.collageWindow) && <option value={form.collageWindow}>{form.collageWindow}</option>}<option value="1h">1 hour</option><option value="12h">12 hours</option><option value="24h">24 hours</option><option value="7d">7 days</option></select></Field>}{form.displayMode === "collage" && form.collageStyle !== "avianvisitors_exact" && <Field label="Collage coverage" hint="Coverage applies to Classic and Field plate. Original layout follows AvianVisitors’ species-count density tuning."><select value={form.density} onChange={(e) => update("density", e.target.value)}><option value="sparse">Sparse</option><option value="standard">Balanced</option><option value="full">Full screen</option></select></Field>}<Field label="Placeholder palette" hint="Applies to birds without artwork."><select value={form.palette} onChange={(e) => update("palette", e.target.value)}><option>earthy</option><option>muted garden</option><option>indigo &amp; vermillion</option></select></Field><ColorPickerField label="Artwork background" value={form.paperTone} onChange={(value) => update("paperTone", value)} /><ColorPickerField label="Font color" value={form.fontTone} onChange={(value) => update("fontTone", value)} /><Field label="Bird name language" hint="Norwegian uses the NNKF/AviList 2025 database imported from BirdLife Norge."><select value={form.language} onChange={(e) => update("language", e.target.value)}><option value="no">Norwegian (bokmål)</option><option value="en">English detection name</option></select></Field></div><PackPriority packs={packs} selected={form.assetPacks} onChange={ids => update("assetPacks", ids)} />{form.displayMode === "collage" && form.collageStyle === "avianvisitors_exact" && <div className="toggle-row"><div><strong>Handwritten bird names</strong><p>Write each bird’s common name along the silhouette, in the AvianVisitors field-hand style.</p></div><button type="button" className={form.handwrittenNames ? "toggle on" : "toggle"} aria-label="Toggle handwritten bird names" aria-pressed={form.handwrittenNames} onClick={() => update("handwrittenNames", !form.handwrittenNames)}><i></i></button></div>}{form.displayMode !== "journal" && <div className="toggle-row"><div><strong>Show common and scientific names</strong><p>Birds are numbered in the artwork and matched to a classical handwritten natural-history legend. Callouts are kept clear of the bird silhouettes.</p></div><button type="button" className={form.labels ? "toggle on" : "toggle"} aria-label="Toggle Norwegian and Latin bird names" aria-pressed={form.labels} onClick={() => update("labels", !form.labels)}><i></i></button></div>}{form.displayMode === "collage" && form.labels && <Field label="Legend script size" hint="Set the size of the old field-guide script used for Norwegian and scientific names."><select value={form.scriptSize} onChange={(e) => update("scriptSize", e.target.value)}><option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option></select></Field>}</>;
}
const COLOR_PRESETS = [
  { name: "Sepia", value: "#f2e4c9" }, { name: "White", value: "#ffffff" }, { name: "Black", value: "#000000" },
  { name: "Red", value: "#d32f2f" }, { name: "Orange", value: "#ed6c02" }, { name: "Yellow", value: "#f9a825" },
  { name: "Green", value: "#388e3c" }, { name: "Blue", value: "#1976d2" }, { name: "Purple", value: "#7b1fa2" },
  { name: "Ink", value: "#4a3929" },
];
function ColorPickerField({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return <div className="field color-field"><span>{label}</span><div className="color-picker-row"><input type="color" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)} /><code>{value.toUpperCase()}</code></div><div className="color-swatch-list" role="group" aria-label={`${label} presets`}>{COLOR_PRESETS.map((preset) => <button type="button" key={preset.name} className={`color-swatch${value.toLowerCase() === preset.value ? " selected" : ""}`} style={{ backgroundColor: preset.value }} title={preset.name} aria-label={`${label}: ${preset.name}`} aria-pressed={value.toLowerCase() === preset.value} onClick={() => onChange(preset.value)} />)}</div></div>;
}
const LAYOUT_OPTIONS = [
  { id: "collage", label: "Living collage", image: "/layouts/collage.jpg" },
  { id: "exact", label: "Avian Visitors original", image: "/layouts/exact.jpg" },
  { id: "field-plate", label: "Field plate", image: "/layouts/field-plate.jpg" },
  { id: "latest", label: "Latest visitor", image: "/layouts/latest.jpg" },
  { id: "journal", label: "Field journal", image: "/layouts/journal.jpg" },
];
function layoutId(form: Settings): string {
  if (form.displayMode === "journal") return "journal";
  if (form.displayMode === "latest") return "latest";
  if (form.collageStyle === "avianvisitors_exact") return "exact";
  return form.collageStyle === "avianvisitors_horizontal" ? "field-plate" : "collage";
}
function applyLayout(form: Settings, id: string, update: (k: keyof Settings, v: string | boolean | string[]) => void) {
  if (id === "journal") { update("displayMode", "journal"); }
  else if (id === "latest") { update("displayMode", "latest"); }
  else if (id === "field-plate") { update("displayMode", "collage"); update("collageStyle", "avianvisitors_horizontal"); }
  else if (id === "exact") { update("displayMode", "collage"); update("collageStyle", "avianvisitors_exact"); }
  else { update("displayMode", "collage"); update("collageStyle", "classic"); }
}
function LayoutPicker({ selected, onSelect }: { selected: string; onSelect: (id: string) => void }) { return <div className="layout-editor"><div className="layout-options">{LAYOUT_OPTIONS.map((option) => <button type="button" key={option.id} className={`layout-option ${selected === option.id ? "selected" : ""}`} aria-pressed={selected === option.id} onClick={() => onSelect(option.id)}><img src={option.image} alt={option.label} /><span>{option.label}</span></button>)}</div><figure><img className="layout-preview" alt="Example of selected layout" src={LAYOUT_OPTIONS.find(option => option.id === selected)?.image} /><figcaption>Layout preview</figcaption></figure></div>; }
function DisplayForm({ form, update }: { form: Settings; update: (k: keyof Settings, v: string | boolean | string[]) => void }) { return <><div className="form-grid"><Field label="TV updates at most every"><select value={form.refreshMinutes} onChange={(e) => update("refreshMinutes", e.target.value)}>{!["5", "15", "30"].includes(form.refreshMinutes) && <option value={form.refreshMinutes}>{form.refreshMinutes} minutes</option>}<option value="5">5 minutes</option><option value="15">15 minutes</option><option value="30">30 minutes</option></select></Field></div><div className="form-grid"><Field label="TV MAC address" hint="Needed for automatic wake; for example AA:BB:CC:DD:EE:FF."><input value={form.tvMac} placeholder="AA:BB:CC:DD:EE:FF" onChange={(e) => update("tvMac", e.target.value)} /></Field></div><div className="form-grid"><Field label="Quiet hours start"><input type="time" value={form.quietStart} onChange={(e) => update("quietStart", e.target.value)} /></Field><Field label="Quiet hours end"><input type="time" value={form.quietEnd} onChange={(e) => update("quietEnd", e.target.value)} /></Field></div><div className="toggle-row"><div><strong>Automatically select new artwork on TV</strong><p>Uploads and selects the newest composition at the chosen cadence.</p></div><button type="button" className={form.tvAutoUpdate ? "toggle on" : "toggle"} aria-label="Toggle automatic TV updates" aria-pressed={form.tvAutoUpdate} onClick={() => update("tvAutoUpdate", !form.tvAutoUpdate)}><i></i></button></div><div className="toggle-row"><div><strong>Wake TV for a new composition</strong><p>Sends a Wake-on-LAN packet before an automatic update, only outside quiet hours.</p></div><button type="button" className={form.wakeTv ? "toggle on" : "toggle"} aria-label="Toggle wake TV" aria-pressed={form.wakeTv} onClick={() => update("wakeTv", !form.wakeTv)}><i></i></button></div></>; }
function AssetStep({ form, update, view, onRemoved }: { form: Settings; onRemoved?: (id: string) => void; view?: "Installed" | "Browse"; update: (k: keyof Settings, v: string | boolean | string[]) => void }) {
  const [catalog, setCatalog] = useState<Array<{ id: string; version?: string; download_url: string; sha256: string }>>([]);
  const [packageUrl, setPackageUrl] = useState("");
  const [message, setMessage] = useState("");
  const [installed, setInstalled] = useState<Array<{ id: string; illustrations: number; sketches: number }>>([]);
  const [avianCatalog, setAvianCatalog] = useState<AvianVisitorsBundle[]>([]);
  const [loadingAvianCatalog, setLoadingAvianCatalog] = useState(false);
  const avianInstallJobs = useRef(new Set<number>());
  const jobs = usePackageJobs();

  const loadCatalog = async () => { try { const catalogUrl = form.catalogUrl || DEFAULT_ARTWORK_CATALOG_URL; await api.saveSettings({ package_catalog_url: catalogUrl }); const items = await api.packageCatalog(); setCatalog(items); setMessage(items.length ? "Catalog URL saved and loaded — install a pack below." : "Catalog URL saved, but the catalog listed no installable packs. Check that entries include id, an HTTPS download_url, and a 64-character sha256."); } catch { setMessage("Could not load catalog. Check that it is a public HTTPS JSON URL."); } };
  const install = async (entry: { id: string; download_url: string }) => { try { const job = await api.installPackageUrl(entry.download_url, entry.id); setMessage(`Install job ${job.id} queued — track it in Activity log.`); } catch { setMessage("Could not queue this package."); } };
  const loadAvianCatalog = async () => { setLoadingAvianCatalog(true); try { const items = await api.avianVisitorsCatalog(); setAvianCatalog(items); setMessage(items.length ? "AvianVisitors bundles loaded." : "No installable AvianVisitors bundles were listed."); } catch (err) { setMessage(err instanceof ApiError ? `Could not load AvianVisitors bundles: ${err.message}` : "Could not load the AvianVisitors bundle catalog."); } finally { setLoadingAvianCatalog(false); } };
  const installAvianBundle = async (entry: AvianVisitorsBundle) => { try { const job = await api.installAvianVisitorsBundle(entry.id); avianInstallJobs.current.add(job.id); setMessage(`${entry.name} queued. It will be selected for artwork when installation completes.`); } catch { setMessage(`Could not queue ${entry.name}.`); } };
  const installUrl = async () => { if (!packageUrl.trim()) return; try { const job = await api.installPackageUrl(packageUrl.trim()); setMessage(`Install job ${job.id} queued — track it in Activity log.`); setPackageUrl(""); } catch { setMessage("Could not queue download. Use a direct HTTPS ZIP URL."); } };
  const upload = async (event: React.ChangeEvent<HTMLInputElement>) => { const file = event.target.files?.[0]; if (!file) return; try { const job = await api.uploadPackage(file); setMessage(`Upload job ${job.id} queued — track it in Activity log.`); } catch { setMessage("Could not upload package. Choose a ZIP file with a safe filename."); } event.target.value = ""; };
  useEffect(() => { void api.packs().then(setInstalled).catch(() => undefined); }, []);
  const [removing, setRemoving] = useState<string | null>(null);
  const removePack = async (id: string) => {
    if (!window.confirm("Remove the installed pack " + id + "?")) return;
    setRemoving(id);
    try {
      await api.deletePack(id);
      setInstalled(previous => previous.filter(pack => pack.id !== id));
      onRemoved?.(id);
      setMessage("Artwork pack removed.");
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : "Could not remove artwork pack.");
    } finally {
      setRemoving(null);
    }
  };
  const reportedJobs = useRef(new Set<number>());
  useEffect(() => {
    const finished = jobs.filter((job) => job.status === "completed" || job.status === "failed");
    const newlyFinished = finished.find((job) => !reportedJobs.current.has(job.id));
    const completedAvianInstall = finished.find((job) => avianInstallJobs.current.has(job.id) && job.status === "completed");
    if (!finished.length) return;
    finished.forEach((job) => reportedJobs.current.add(job.id));
    if (completedAvianInstall?.result?.id) {
      update("assetPacks", [completedAvianInstall.result.id]);
      avianInstallJobs.current.delete(completedAvianInstall.id);
    }
    if (!newlyFinished) return;
    void api.packs().then(setInstalled).catch(() => undefined);
    setMessage(newlyFinished.status === "completed" ? newlyFinished.kind === "package_avianvisitors_install" ? "AvianVisitors bundle installed and selected. Click Save or Finish setup to apply the selection." : "Artwork pack loaded successfully — it is now available to BirdFrame." : `Artwork pack could not be loaded: ${newlyFinished.error || "installation failed"}`);
  }, [jobs]);
  return <div>{view !== "Installed" && <><div className="form-grid one"><Field label="Artwork catalog URL" hint="Your AvianAssets catalog is https://avianassets.simenf.com/catalog.json — or any compatible HTTPS catalog."><input value={form.catalogUrl} placeholder="https://avianassets.simenf.com/catalog.json" onChange={(e) => update("catalogUrl", e.target.value)} /></Field></div><div className="button-row"><button type="button" className="button ghost" onClick={() => void loadCatalog()}>Load AvianAssets packages</button></div>{catalog.length > 0 && <div className="package-list">{catalog.map((entry) => <div className="package-entry" key={entry.id}><span><strong>{entry.id}</strong><small>{entry.version || "catalog package"}</small></span><button type="button" className="button small" onClick={() => void install(entry)}>Install</button></div>)}</div>}<div className="toggle-row"><div><strong>AvianVisitors hosted bundles</strong><p>Browse AvianVisitors’ official and community bundles. Imported packs are stored separately from AvianAssets packs.</p></div></div><div className="button-row"><button type="button" className="button ghost" disabled={loadingAvianCatalog} onClick={() => void loadAvianCatalog()}>{loadingAvianCatalog ? "Loading…" : "Load AvianVisitors bundles"}</button></div>{avianCatalog.length > 0 && <div className="package-list">{avianCatalog.map((entry) => <div className="package-entry" key={entry.id}><span><strong>{entry.name}</strong><small>{entry.coverage} · {entry.style} · {entry.species_count ? `${entry.species_count} species` : `${entry.source} bundle`}{entry.license ? ` · ${entry.license}` : ""}</small><small>By {entry.creator} · v{entry.version}</small></span><button type="button" className="button small" onClick={() => void installAvianBundle(entry)}>Install</button></div>)}</div>}<div className="form-grid one"><Field label="Upload a ZIP pack" hint="Install directly from a local file — for example avianvisitors-western-us.zip."><input type="file" accept=".zip,application/zip" onChange={(event) => void upload(event)} /></Field><Field label="Direct HTTPS ZIP URL" hint="Downloads and installs after validation."><input value={packageUrl} placeholder="https://example.org/birds.zip" onChange={(event) => setPackageUrl(event.target.value)} /></Field></div><div className="button-row"><button type="button" className="button primary" onClick={() => void installUrl()}>Install URL pack</button></div></>}{message && <p className="form-notice">{message}</p>}<div className="toggle-row"><div><strong>Install activity</strong><p>Installs run in the background — progress and failures appear here and in Activity log.</p></div></div>{jobs.length > 0 ? <div className="package-list">{jobs.map((job) => <PackageJob key={job.id} job={job} />)}</div> : <p className="help-text">No package installs yet.</p>}{view !== "Browse" && <><div className="toggle-row"><div><strong>Installed packs</strong><p>Packs available to the collage, with illustration and sketch counts.</p></div></div>{installed.length > 0 ? <div className="package-list">{installed.map((pack) => <div className="package-entry" key={pack.id}><span><strong>{pack.id}</strong><small>{pack.illustrations} illustrations · {pack.sketches} sketches</small></span><button className="button ghost" type="button" onClick={() => update("assetPacks", [pack.id, ...form.assetPacks.filter(id => id !== pack.id)])} disabled={form.assetPacks[0] === pack.id}>Prioritize</button>{onRemoved && <button className="button ghost" type="button" disabled={removing !== null} onClick={() => void removePack(pack.id)}>{removing === pack.id ? "Removing…" : "Remove"}</button>}</div>)}</div> : <p className="help-text">No packs installed yet — load the catalog, upload a ZIP, or browse packs to install one.</p>}</>}</div>;
}

type Job = { id: number; kind: string; status: string; error?: string; updated_at: string; result?: { id?: string; phase?: string; progress?: number } };

function usePackageJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  useEffect(() => {
    let alive = true;
    const refresh = async () => { try { const all = await api.jobs(); if (alive) setJobs(all.filter((job) => job.kind.startsWith("package"))); } catch { /* service may be starting */ } };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 2000);
    return () => { alive = false; window.clearInterval(timer); };
  }, []);
  return jobs;
}

function PackageJob({ job }: { job: Job }) {
  const active = job.status === "queued" || job.status === "running";
  const pct = job.status === "completed" || job.status === "failed" ? 100 : Math.max(0, Math.min(100, Math.round((job.result?.progress ?? 0) * 100)));
  const label = job.kind === "package_avianvisitors_install" ? "AvianVisitors bundle" : job.kind === "package_install" ? "AvianAssets catalog" : job.kind === "package_upload" ? "Uploaded pack" : "URL install";
  const detail = job.status === "failed" ? job.error || "Install failed" : job.status === "completed" ? "Installed" : job.status === "queued" ? "Queued…" : `${job.result?.phase === "extracting" ? "Extracting" : job.result?.phase === "installing" ? "Installing" : "Downloading"} ${pct}%`;
  return <div className="package-entry job-entry"><span><strong>{label}</strong><small>{detail}</small></span>{active && <span className="progress-track"><span className="progress-fill" style={{ width: `${Math.max(3, pct)}%` }}></span></span>}</div>;
}
function stepTitle(step: Step, source: string) { return ({ location: "Where do your birds live?", source: source === "birdweather-public" ? "Connect a public BirdWeather station" : source === "birdweather" ? "Connect your BirdWeather station" : "Connect a Birdnet-GO or Birdframe Birdprovider", tv: "Set up your Frame and display", artwork: "Choose the character of your artwork", assets: "Install artwork packs" })[step]; }
function toPayload(s: Settings) { const confidenceThreshold = Number(s.confidenceThreshold); return { location_label: s.label, latitude: s.latitude ? Number(s.latitude) : null, longitude: s.longitude ? Number(s.longitude) : null, timezone: s.timezone, language: s.language, detection_source: s.source === "birdnet" ? "birdnet_go" : s.source === "birdweather-public" ? "birdweather_public" : "birdweather", birdweather_token: s.birdweatherToken || undefined, birdweather_public_station_id: /^\d+$/.test(s.birdweatherPublicStationId) ? Number(s.birdweatherPublicStationId) : null, birdnet_go_url: s.birdnetUrl, confidence_threshold: Number.isFinite(confidenceThreshold) ? confidenceThreshold : 0.8, tv_name: s.tvName, tv_host: s.tvIp, tv_mac: s.tvMac, display_mode: s.displayMode === "latest" ? "latest_visitor" : s.displayMode === "journal" ? "journal" : "collage", collage_hours: s.collageWindow === "7d" ? 168 : Number.parseInt(s.collageWindow, 10), tv_auto_update_enabled: s.tvAutoUpdate, tv_wake_enabled: s.wakeTv, tv_quiet_hours_start: s.quietStart, tv_quiet_hours_end: s.quietEnd, tv_update_minutes: Number(s.refreshMinutes), openrouter_api_key: s.openrouterApiKey || undefined, openrouter_model: s.openrouterModel, paper_tone: s.paperTone, font_tone: s.fontTone, palette: s.palette === "earthy" ? "classic" : s.palette === "muted garden" ? "muted" : "vivid", collage_density: s.density, collage_style: s.collageStyle, labels_enabled: s.labels, collage_handwritten_names_enabled: s.handwrittenNames, legend_script_size: s.scriptSize, package_catalog_url: s.catalogUrl, asset_pack_ids: s.assetPacks, asset_variant: s.assetVariant }; }
function fromApiSettings(raw: Record<string, unknown>): Settings { return { ...defaults, label: String(raw.location_label || ""), latitude: raw.latitude == null ? "" : String(raw.latitude), longitude: raw.longitude == null ? "" : String(raw.longitude), timezone: String(raw.timezone || defaults.timezone), language: raw.language === "en" ? "en" : "no", source: raw.detection_source === "birdnet_go" ? "birdnet" : raw.detection_source === "birdweather_public" ? "birdweather-public" : "birdweather", birdweatherPublicStationId: raw.birdweather_public_station_id == null ? "" : String(raw.birdweather_public_station_id), birdnetUrl: String(raw.birdnet_go_url || defaults.birdnetUrl), confidenceThreshold: raw.confidence_threshold == null ? defaults.confidenceThreshold : String(raw.confidence_threshold), tvName: String(raw.tv_name || ""), tvIp: String(raw.tv_host || ""), tvMac: String(raw.tv_mac || ""), displayMode: raw.display_mode === "latest_visitor" ? "latest" : raw.display_mode === "journal" ? "journal" : "collage", collageWindow: `${raw.collage_hours || 24}h`.replace("168h", "7d"), tvAutoUpdate: raw.tv_auto_update_enabled !== false, wakeTv: Boolean(raw.tv_wake_enabled), quietStart: String(raw.tv_quiet_hours_start || ""), quietEnd: String(raw.tv_quiet_hours_end || ""), refreshMinutes: String(raw.tv_update_minutes || 5), openrouterModel: String(raw.openrouter_model || ""), generationPrompt: String(raw.generation_prompt || "kachoe"), promptAddendum: String(raw.custom_prompt_addendum || ""), paperTone: String(raw.paper_tone || defaults.paperTone), fontTone: String(raw.font_tone || defaults.fontTone), palette: raw.palette === "muted" ? "muted garden" : raw.palette === "vivid" ? "indigo & vermillion" : "earthy", density: String(raw.collage_density || "standard"), collageStyle: raw.collage_style === "avianvisitors_exact" ? "avianvisitors_exact" : raw.collage_style === "avianvisitors_horizontal" ? "avianvisitors_horizontal" : "classic", labels: Boolean(raw.labels_enabled), handwrittenNames: Boolean(raw.collage_handwritten_names_enabled), scriptSize: String(raw.legend_script_size || "medium"), catalogUrl: String(raw.package_catalog_url || ""), assetPacks: Array.isArray(raw.asset_pack_ids) ? raw.asset_pack_ids.map(String) : [String(raw.asset_pack_id || "all")], assetVariant: raw.asset_variant === "sketches" ? "sketches" : "illustrations" }; }

function SettingsPanelContent() {
  const [form, setForm] = useState<Settings>(defaults); const [message, setMessage] = useState("");
  const [models, setModels] = useState<Array<{ id: string; name?: string }>>([]); const [operations, setOperations] = useState("");
  const [hasOpenRouterKey, setHasOpenRouterKey] = useState(false);
  const [prompts, setPrompts] = useState<Awaited<ReturnType<typeof api.generationPrompts>>>([]);
  const [providerReady, setProviderReady] = useState(false);
  const { birds, loadError } = useObservedBirds();
  const missingCount = birds?.filter((bird) => !bird.has_artwork).length;
  const update = (key: keyof Settings, value: string | boolean | string[]) => setForm((old) => ({ ...old, [key]: value }));
  useEffect(() => { void Promise.all([api.settings(), api.generationPrompts()]).then(([raw, library]) => { setForm(fromApiSettings(raw)); setPrompts(library); setHasOpenRouterKey(Boolean(raw.has_openrouter_api_key)); setProviderReady(true); }).catch(() => setMessage("Could not load generation settings. Reopen this section to retry.")); }, []);
  const save = async (e?: FormEvent) => { e?.preventDefault(); try { await api.saveSettings({openrouter_api_key: form.openrouterApiKey || undefined, openrouter_model: form.openrouterModel, generation_prompt: form.generationPrompt, custom_prompt_addendum: form.promptAddendum}); setMessage("Settings saved. API keys are encrypted at rest."); if (form.openrouterApiKey.trim()) setHasOpenRouterKey(true); return true; } catch { setMessage("Could not save yet. Make sure the BirdFrame API is running."); return false; } };
  const loadModels = async () => { if (!await save()) return; try { setModels(await api.models()); setOperations("Image-capable OpenRouter models loaded."); } catch { setOperations("Could not load models. Check the API key and try again."); } };
  const generate = async () => { if (!await save()) return; try { const species = (await api.observedBirds()).filter((entry) => !entry.has_artwork).slice(0, 12).map(({ common_name, scientific_name }) => ({ common_name, scientific_name })); if (!species.length) { setOperations("All observed species already have artwork."); return; } const job = await api.generateArt({ species, poses: "both" }); setOperations(`Artwork job ${job.id} queued for ${species.length} species missing artwork. Track it in Settings → Activity.`); } catch { setOperations("Could not start artwork generation. Load a model and confirm detections are available."); } };
  return <form className="settings-form" onSubmit={save}><fieldset className="editor-fields" disabled={!providerReady}>
    <section className="settings-section"><div><p className="eyebrow">OPENROUTER ARTWORK</p><h2>Create your bird library</h2><p>Save your key, load the available image models, choose one, then generate reusable bird assets for the species BirdFrame has observed but still lacks artwork for.</p></div><div><div className="form-grid"><Field label="OpenRouter API key" hint="Encrypted at rest and never returned to the browser after saving." badge={hasOpenRouterKey ? <em className="saved-badge">✓ Key saved</em> : undefined}><input type="password" value={form.openrouterApiKey} placeholder={hasOpenRouterKey ? "sk-or-v1-… (replace only if needed)" : "sk-or-v1-…"} onChange={(e) => update("openrouterApiKey", e.target.value)} /></Field><Field label="Image model"><input list="openrouter-models" value={form.openrouterModel} placeholder="Save key, then load models" onChange={(e) => update("openrouterModel", e.target.value)} /><datalist id="openrouter-models">{models.map((model) => <option key={model.id} value={model.id}>{model.name || model.id}</option>)}</datalist></Field><Field label="Generation prompt" hint={prompts.find(prompt => prompt.id === form.generationPrompt)?.direction}>
      <select value={form.generationPrompt} onChange={e => update("generationPrompt", e.target.value)}>
        {prompts.map(prompt => <option key={prompt.id} value={prompt.id}>{prompt.name}</option>)}
      </select>
    </Field><Field label="Additional prompt instructions" hint="Optional instructions applied to individual and bulk generation.">
      <textarea rows={4} maxLength={4000} value={form.promptAddendum} onChange={e => update("promptAddendum", e.target.value)} />
    </Field></div><div className="setup-actions"><button type="button" className="button ghost" onClick={() => void loadModels()}>Load image models</button><button type="button" className="button primary" onClick={() => void generate()}>{missingCount === undefined ? (loadError || "Counting missing species…") : missingCount > 0 ? `Generate artwork for ${missingCount} missing species (${Math.min(missingCount, 12) * 2} generations per job)` : "Generate artwork for missing species"}</button></div>{operations && <p className="form-notice">{operations}</p>}<div className="callout"><span>⚠</span><div><strong>Generation provider</strong><p>Your provider may charge for generation. A batch includes up to 12 species, with two poses per species.</p></div></div><p className="help-text">Generated PNG assets and compositions are stored under <code>/data/art</code>; Docker Compose maps that directory to <code>./data</code> by default, so they survive image/container updates.</p></div></section>

    <footer className="save-bar"><span>{message}</span><button className="button primary" type="submit">Save changes</button></footer></fieldset>
  </form>;
}

function StationEditor({section, onSaved}: {
  section: Exclude<SettingsSection, "access" | "activity">;
  onSaved: (settings: Record<string, unknown>) => void;
}) {
  const [baseline, setBaseline] = useState<Settings | null>(null);
  const [form, setForm] = useState<Settings>(defaults);
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [libraryTab, setLibraryTab] = useState<"Installed" | "Browse" | "Generation">("Installed");
  useEffect(() => {
    let active = true;
    api.settings().then(raw => {
      if (!active) return;
      const loaded = fromApiSettings(raw);
      setForm(section === "appearance" || section === "library" ? {...loaded, assetPacks: loaded.assetPacks.filter(id => id !== "all")} : loaded);
      setBaseline(loaded);
      setMessage("");
    }).catch(() => { if (active) setMessage("Settings could not be loaded."); });
    return () => { active = false; };
  }, [attempt, section]);
  const update = (key: keyof Settings, value: string | boolean | string[]) => {
    setForm(previous => ({...previous, [key]: value}));
    setMessage("");
  };
  const save = async () => {
    if (!baseline) return;
    const invalid = section === "source" && validateLocation(form);
    if (invalid) { setMessage(invalid); return; }
    setSaving(true);
    try {
      const original: Record<string, unknown> = toPayload(baseline);
      const changes = Object.fromEntries(Object.entries(toPayload(form)).filter(([key,value]) => JSON.stringify(value) !== JSON.stringify(original[key])));
      const raw = Object.keys(changes).length ? await api.saveSettings(changes) : await api.settings();
      const saved = fromApiSettings(raw);
      setBaseline(saved);
      setForm(saved);
      setMessage("Changes saved.");
      onSaved(raw);
    } catch (err) {
      setMessage(err instanceof ApiError ? err.message : "Could not save changes. Try again.");
    } finally { setSaving(false); }
  };
  if (!baseline) return <p role="status">{message || "Loading settings…"} {message && <button className="button ghost" onClick={() => setAttempt(attempt+1)}>Retry</button>}</p>;
  return <>
    <fieldset className="editor-fields" disabled={saving}>
      {section === "source" && <><SourceForm form={form} update={update} /><h3>Location</h3><LocationForm form={form} update={update} /></>}
      {section === "frame" && <><TvForm form={form} update={update} /><DisplayForm form={form} update={update} /></>}
      {section === "appearance" && <ArtworkForm form={form} update={update} />}
      {section === "library" && <><div className="library-tabs">{(["Installed","Browse","Generation"] as const).map(tab =>
        <button key={tab} type="button" aria-pressed={tab===libraryTab} onClick={() => setLibraryTab(tab)}>{tab}</button>)}</div>
        {libraryTab === "Generation" ? <SettingsPanelContent /> : <AssetStep form={form} update={update} view={libraryTab} onRemoved={id => {
          const remove = (settings: Settings) => {
            const remaining = settings.assetPacks.filter(name => name !== id);
            return {...settings, assetPacks: remaining};
          };
          setForm(remove);
          setBaseline(previous => previous && remove(previous));
        }} />}
      </>}
    </fieldset>
    {!(section === "library" && libraryTab === "Generation") && <div className="journal-actions">
      <button className="button primary" disabled={saving} onClick={() => void save()}>{saving ? "Saving…" : section === "appearance" ? "Save appearance" : "Save changes"}</button>
      {section === "frame" && <button className="button ghost" disabled={saving || !baseline.tvIp || baseline.tvIp !== form.tvIp} onClick={async () => {
        try { const job = await api.pushTv(); setMessage("Test delivery queued (job " + job.id + "). Check Activity for the result."); }
        catch (err) { setMessage(err instanceof ApiError ? err.message : "Could not send test artwork."); }
      }}>Send test artwork</button>}
      <span role="status">{message}</span></div>}
  </>;
}

function DisplayConnection() { return (<section className="settings-section"><div><p className="eyebrow">DISPLAY API</p><h2>Same art, anywhere</h2><p>The JPEG endpoint serves the byte-identical composition sent to the Frame.</p></div><div className="api-url"><code>{window.location.origin}/api/v1/display/current.jpg</code><a href="/api/v1/display/current.jpg" target="_blank">Open ↗</a></div></section>); }

function AccountPage({ user }: { user: { username: string; is_admin: boolean } }) {
  const [keys, setKeys] = useState<ApiKey[]>([]); const [users, setUsers] = useState<User[]>([]);
  const [keyName, setKeyName] = useState(""); const [created, setCreated] = useState<ApiKeyCreated | null>(null);
  const [newUser, setNewUser] = useState({ username: "", password: "", is_admin: false });
  const [message, setMessage] = useState(""); const [busy, setBusy] = useState(false);
  const load = async () => { try { const [keyList, userList] = await Promise.all([api.listApiKeys(), user.is_admin ? api.listUsers() : Promise.resolve([])]); setKeys(keyList); setUsers(userList); } catch { setMessage("Could not load API keys."); } };
  useEffect(() => { void load(); }, [user.is_admin]);
  const createKey = async () => { if (!keyName.trim()) return; setBusy(true); try { setCreated(await api.createApiKey(keyName.trim())); setKeyName(""); setMessage(""); await load(); } catch { setMessage("Could not create API key."); } finally { setBusy(false); } };
  const revokeKey = async (id: number) => { try { await api.revokeApiKey(id); setCreated(null); await load(); } catch { setMessage("Could not revoke API key."); } };
  const addUser = async () => { if (newUser.username.length < 3 || newUser.password.length < 8) { setMessage("Username needs 3+ characters and password 8+."); return; } setBusy(true); try { await api.createUser(newUser); setNewUser({ username: "", password: "", is_admin: false }); setMessage(""); await load(); } catch (err) { setMessage(err instanceof ApiError ? err.message : "Could not create user."); } finally { setBusy(false); } };
  return <section className="panel settings-form account-page"><section className="settings-section"><div><p className="eyebrow">ACCESS</p><h2>API keys and users</h2><p>Keys authenticate scripts and other clients; the web UI uses a key tied to your login. Signed in as <strong>{user.username}</strong>{user.is_admin ? " (admin)" : ""}.</p></div><div><div className="form-grid"><Field label="New API key name"><input value={keyName} placeholder="e.g. wall display client" onChange={(e) => setKeyName(e.target.value)} /></Field></div><div className="button-row"><button type="button" className="button primary" disabled={busy || !keyName.trim()} onClick={() => void createKey()}>Generate API key</button></div>{created && <div className="api-url"><code>{created.key}</code></div>}{created && <p className="help-text">Copy this key now — it is shown only once. It acts as your account until revoked.</p>}<div className="package-list">{keys.map((key) => <div className="package-entry" key={key.id}><span><strong>{key.name}</strong><small>{key.prefix}… · created {new Date(key.created_at).toLocaleDateString()}{key.last_used_at ? ` · last used ${new Date(key.last_used_at).toLocaleString()}` : " · never used"}</small></span><button type="button" className="button small" onClick={() => void revokeKey(key.id)}>Revoke</button></div>)}</div>{keys.length === 0 && <p className="help-text">No API keys yet — generate one for scripts or other clients.</p>}{user.is_admin && <><div className="toggle-row"><div><strong>Users</strong><p>Additional accounts can sign in to the web UI. Only admins manage users; keys always belong to an account.</p></div></div><div className="form-grid"><Field label="New username"><input value={newUser.username} autoComplete="off" onChange={(e) => setNewUser({ ...newUser, username: e.target.value })} /></Field><Field label="Password (min 8 characters)"><input type="password" value={newUser.password} autoComplete="new-password" onChange={(e) => setNewUser({ ...newUser, password: e.target.value })} /></Field></div><div className="button-row"><button type="button" className="button ghost" disabled={busy} onClick={() => void addUser()}>Create user</button><label className="field field-inline"><input type="checkbox" checked={newUser.is_admin} onChange={(e) => setNewUser({ ...newUser, is_admin: e.target.checked })} /><span>Admin</span></label></div><div className="package-list">{users.map((u) => <div className="package-entry" key={u.id}><span><strong>{u.username}</strong><small>{u.is_admin ? "admin" : "user"} · created {new Date(u.created_at).toLocaleDateString()}</small></span></div>)}</div></>}{message && <p className="form-notice">{message}</p>}</div></section></section>;
}

function LogsPage() {
  const pageSize = 25; const [entries, setEntries] = useState<LogEntry[]>([]); const [offset, setOffset] = useState(0); const [total, setTotal] = useState(0); const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const refresh = async (nextOffset = offset) => { setLoading(true); try { const result = await api.logs(nextOffset, pageSize); setEntries(result.items); setTotal(result.total); setOffset(result.offset); setError(""); } catch { setError("Could not load activity. Refresh to try again."); } finally { setLoading(false); } };
  useEffect(() => { void refresh(0); }, []);
  const previous = () => void refresh(Math.max(0, offset - pageSize)); const next = () => void refresh(offset + pageSize);
  const first = total === 0 ? 0 : offset + 1; const last = Math.min(total, offset + entries.length);
  return <section className="panel logs-page"><div className="panel-heading"><div><p className="eyebrow">ACTIVITY LOG</p><h2>What BirdFrame is doing</h2><p className="muted">Source, artwork and display events. Credentials are never written here.</p></div><button type="button" className="button ghost" disabled={loading} onClick={() => void refresh()}>{loading ? "Refreshing…" : "Refresh"}</button></div>{error && <p role="alert">{error}</p>}<div className="detection-list">{entries.length ? entries.map((entry) => <div className="detection" key={entry.id}><div className="bird-thumb">{entry.level === "ERROR" ? "!" : entry.level === "WARNING" ? "!" : "i"}</div><div><strong>{entry.level}</strong><p>{entry.message}</p></div><div className="detection-meta"><span>{new Date(entry.created_at).toLocaleString()}</span></div></div>) : !error && !loading && <EmptyState icon="i" title="No events yet" description="Events will appear after saving settings or receiving detections." />}</div><div className="pagination"><span>{total ? `${first}–${last} of ${total}` : "0 events"}</span><div><button type="button" className="button ghost" disabled={loading || offset === 0} onClick={previous}>← Newer</button><button type="button" className="button ghost" disabled={loading || offset + entries.length >= total} onClick={next}>Older →</button></div></div></section>
}
