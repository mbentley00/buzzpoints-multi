import { Fragment, useEffect, useMemo, useState } from "react";
import { Link, NavLink, Navigate, useParams } from "react-router-dom";
import { useAuth, Role } from "../auth";
import { refreshIndex } from "../data";
import { Visibility } from "../types";
import { Loading, AuthNav } from "../components/Common";
import { BulkImport } from "../components/BulkImport";
import { LocalImport } from "../components/LocalImport";
import { BonusTextRepair } from "../components/BonusTextRepair";
import { BundledFills } from "../components/BundledFills";
import { BackupPanel } from "../components/BackupPanel";
import { formatDate, searchable } from "../util";
import { buildModaqExport, SetSourceLike } from "../modaqExport";
import { useDocTitle } from "../title";
import { Attestation } from "../components/PublicAttest";
import type { PublicAttestation } from "../../api/_lib/attest";

interface AdminSet {
  slug: string; name: string; owner: string | null; scoring: string; hasBonuses: boolean;
  visibility: Visibility; effectiveVisibility: Visibility; autoPublicAt: string | null; inviteCount: number;
  numGames: number; numTeams: number; numPlayers: number; numTossups: number; rounds: number; createdAt: string; attestation?: PublicAttestation;
}
interface PendingSub { id: string; by: string; byName: string; name: string; scoring: string; at: string; visibility: Visibility; attestation?: PublicAttestation; }
const DECLINE_REASONS = [
  "The set isn't public yet: it's still being played or mirrored.",
  "We couldn't confirm your relationship to the set or your permission to make it public.",
  "The stats need fixing before they go public.",
  "This set is already on the site.",
];
interface PublishReq { slug: string; name: string; by: string; at: string; createdAt: string; visibility: Visibility; attestation?: PublicAttestation; }
interface UserRow { email: string; name: string; institution: string | null; createdAt: string; role: Role; }

async function postJson(url: string, body: unknown) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((d as any).error || `Failed (${r.status})`);
  return d;
}

const VIS: Visibility[] = ["listed", "private", "public"];
const ROLES: Role[] = ["user", "moderator", "admin"];

// The admin area is split into tabs, each its own URL (/admin/<tab>). Moderators
// get the first two; the rest are admin-only. /admin alone opens the review
// queue, which is where the approval emails point.
const TABS = [
  { id: "review", label: "Review queue", adminOnly: false },
  { id: "tournaments", label: "Tournaments", adminOnly: false },
  { id: "import", label: "Import & repair", adminOnly: true },
  { id: "backup", label: "Backup", adminOnly: true },
  { id: "users", label: "Users", adminOnly: true },
] as const;
type TabId = (typeof TABS)[number]["id"];

export function Admin() {
  useDocTitle("Admin");
  const { user, isAdmin, isModerator, loading: authLoading } = useAuth();
  const [sets, setSets] = useState<AdminSet[] | null>(null);
  const [pending, setPending] = useState<PendingSub[]>([]);
  const [publishReqs, setPublishReqs] = useState<PublishReq[]>([]);
  const [users, setUsers] = useState<UserRow[] | null>(null);
  const [blocklist, setBlocklist] = useState<string>("");
  const [blocklistDirty, setBlocklistDirty] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [rebuildProg, setRebuildProg] = useState<string | null>(null);
  const [setQuery, setSetQuery] = useState("");
  const { tab: tabParam } = useParams();
  const tabs = TABS.filter((t) => isAdmin || !t.adminOnly);
  const tab: TabId | null = !tabParam ? "review" : (tabs.find((t) => t.id === tabParam)?.id ?? null);
  const shownSets = useMemo(
    () => (sets ?? []).filter((s) => !setQuery.trim() || searchable(`${s.name} ${s.slug} ${s.owner ?? ""}`).includes(searchable(setQuery))),
    [sets, setQuery]
  );

  async function load() {
    setErr(null);
    try {
      const [a, m] = await Promise.all([
        fetch("/api/admin").then((r) => r.json()),
        fetch("/api/moderate").then((r) => r.json()),
      ]);
      if (a.error) throw new Error(a.error);
      setSets(a.sets as AdminSet[]);
      setPending((m.pending as PendingSub[]) ?? []);
      setPublishReqs((m.publishRequests as PublishReq[]) ?? []);
      if (m.users) setUsers(m.users as UserRow[]);
      if (m.blocklist && !blocklistDirty) setBlocklist((m.blocklist as string[]).join("\n"));
    } catch (e) { setErr(String((e as Error).message || e)); }
  }
  useEffect(() => { if (isModerator) load(); }, [isModerator]);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key); setErr(null);
    try { await fn(); } catch (e) { setErr(String((e as Error).message || e)); } finally { setBusy(null); }
  }

  const del = (s: AdminSet) =>
    window.confirm(`Delete "${s.name}" (${s.slug})? This can't be undone.`) &&
    run(s.slug, async () => { await postJson("/api/manage", { slug: s.slug, op: "delete" }); refreshIndex(); await load(); });
  const rebuild = (s: AdminSet) => run(s.slug, () => postJson("/api/manage", { slug: s.slug, op: "reaggregate" }));
  // Re-aggregate every tournament, one request each (each set stays within the
  // function time limit), continuing past individual failures.
  async function rebuildAll() {
    if (!sets?.length) return;
    if (!window.confirm(`Rebuild stats for all ${sets.length} tournaments?`)) return;
    setBusy("rebuild-all"); setErr(null);
    let ok = 0; const fails: string[] = [];
    for (let i = 0; i < sets.length; i++) {
      const s = sets[i];
      setRebuildProg(`Rebuilding ${i + 1} of ${sets.length}: ${s.name}…`);
      try { await postJson("/api/manage", { slug: s.slug, op: "reaggregate" }); ok++; }
      catch (e) { fails.push(`${s.slug} (${(e as Error).message})`); }
    }
    setRebuildProg(null); setBusy(null);
    refreshIndex(); await load();
    if (fails.length) setErr(`Rebuilt ${ok} of ${sets.length}. Failed: ${fails.join("; ")}`);
  }
  const setVisibility = (s: AdminSet, visibility: Visibility) =>
    run(s.slug, async () => { await postJson("/api/manage", { slug: s.slug, op: "settings", visibility }); refreshIndex(); await load(); });

  const approve = (p: PendingSub) =>
    run(`p:${p.id}`, async () => { await postJson("/api/moderate", { op: "approve-submission", id: p.id }); refreshIndex(); await load(); });
  const reject = (p: PendingSub) => {
    const reason = window.prompt(`Reject "${p.name}" by ${p.by}? Reason (optional, emailed):`, "");
    if (reason === null) return; // cancelled
    run(`p:${p.id}`, async () => { await postJson("/api/moderate", { op: "reject-submission", id: p.id, reason }); await load(); });
  };

  // Rebuild a set's uploadable files (packet JSONs, game QBJs, MODAQ roster)
  // from its stored source and hand them over as one zip. The source rides in
  // on the admin backup endpoint, so this needs no server changes — and stays
  // admin-only for the same reason.
  const exportModaq = (s: AdminSet) =>
    run(s.slug, async () => {
      const r = await fetch(`/api/admin?op=backup&slug=${encodeURIComponent(s.slug)}`);
      const b = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error((b as any).error || `Failed (${r.status})`);
      const source = (b as any).files?.["_source.json"] as SetSourceLike | undefined;
      if (!source) throw new Error("This set has no stored source.");
      const zip = await buildModaqExport(source, s.slug);
      const href = URL.createObjectURL(zip);
      const a = document.createElement("a");
      a.href = href; a.download = `${s.slug}-modaq-export.zip`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(href), 4000);
    });

  const approvePublish = (q: PublishReq) =>
    run(`q:${q.slug}`, async () => { await postJson("/api/moderate", { op: "approve-publish", slug: q.slug }); refreshIndex(); await load(); });
  // The decline panel open under one request: a stock reason ("" = custom) and a message.
  const [declining, setDeclining] = useState<{ slug: string; reason: string; note: string } | null>(null);
  const rejectPublish = (q: PublishReq) => {
    if (!declining) return;
    const reason = [declining.reason, declining.note.trim()].filter(Boolean).join(" ");
    run(`q:${q.slug}`, async () => { await postJson("/api/moderate", { op: "reject-publish", slug: q.slug, reason }); setDeclining(null); await load(); });
  };

  const changeRole = (u: UserRow, role: Role) =>
    run(`u:${u.email}`, async () => { await postJson("/api/moderate", { op: "set-role", email: u.email, role }); await load(); });
  const deleteAccount = (u: UserRow) =>
    window.confirm(`Delete account ${u.email}? Their tournaments become unowned.`) &&
    run(`u:${u.email}`, async () => { await postJson("/api/moderate", { op: "delete-account", email: u.email }); await load(); });

  const saveBlocklist = () =>
    run("blocklist", async () => {
      const words = blocklist.split(/[\n,]/).map((w) => w.trim()).filter(Boolean);
      const d = await postJson("/api/moderate", { op: "set-blocklist", words });
      setBlocklist((d.blocklist as string[]).join("\n"));
      setBlocklistDirty(false);
    });

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand">Buzzpoints.org</Link>
          <nav className="nav"><AuthNav /></nav>
        </div>
      </header>
      <main className="content">
        <div className="breadcrumb"><Link to="/" className="link">← All tournaments</Link></div>
        <h1>{isAdmin ? "Admin" : "Moderation"}</h1>
        {authLoading ? (
          <Loading />
        ) : !isModerator ? (
          <p className="caveat">You don't have moderator access.</p>
        ) : !tab ? (
          <Navigate to="/admin" replace />
        ) : (
          <>
            <nav className="admin-tabs" aria-label="Admin sections">
              {tabs.map((t) => {
                const count = t.id === "review" ? pending.length + publishReqs.length : 0;
                return (
                  <NavLink key={t.id} to={t.id === "review" ? "/admin" : `/admin/${t.id}`} end
                    className={() => "admin-tab" + (tab === t.id ? " active" : "")}>
                    {t.label}{count > 0 && <span className="edition-count">{count}</span>}
                  </NavLink>
                );
              })}
            </nav>
            {err && <div className="error-box">{err}</div>}

            {/* Every tab stays mounted and is only hidden, so an import or rebuild
                keeps running (and keeps its log) while you look at another tab. */}
            <section hidden={tab !== "review"}>

            {/* ---- pending first-post submissions ---- */}
            <h2>Pending submissions {pending.length > 0 && <span className="edition-count">{pending.length}</span>}</h2>
            {pending.length === 0 ? (
              <p className="muted">None.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead><tr><th>Tournament</th><th>Submitted by</th><th>Scoring</th><th>Visibility</th><th>When</th><th>Actions</th></tr></thead>
                  <tbody>
                    {pending.map((p) => (
                      <tr key={p.id}>
                        <td>{p.name}</td>
                        <td className="muted">{p.byName}<div className="mono" style={{ fontSize: 12 }}>{p.by}</div><Attestation value={p.attestation} /></td>
                        <td>{p.scoring}</td>
                        <td>{p.visibility}</td>
                        <td className="muted">{formatDate(p.at)}</td>
                        <td className="admin-actions">
                          <button className="btn-link" disabled={busy === `p:${p.id}`} onClick={() => approve(p)}>Approve</button>
                          <button className="btn-link danger" disabled={busy === `p:${p.id}`} onClick={() => reject(p)}>Reject</button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {/* ---- pending public-viewing requests ---- */}
            <h2 className="admin-h2-gap">Public requests {publishReqs.length > 0 && <span className="edition-count">{publishReqs.length}</span>}</h2>
            {publishReqs.length === 0 ? (
              <p className="muted">None.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead><tr><th>Tournament</th><th>Requested by</th><th>Currently</th><th>Uploaded</th><th>Requested</th><th>Actions</th></tr></thead>
                  <tbody>
                    {publishReqs.map((q) => (
                      <Fragment key={q.slug}>
                      <tr>
                        <td><Link to={`/set/${q.slug}`}>{q.name}</Link></td>
                        <td><div className="mono" style={{ fontSize: 12 }}>{q.by}</div><Attestation value={q.attestation} /></td>
                        <td>{q.visibility}</td>
                        <td className="muted">{formatDate(q.createdAt)}</td>
                        <td className="muted">{formatDate(q.at)}</td>
                        <td className="admin-actions">
                          <button className="btn-link" disabled={busy === `q:${q.slug}`} onClick={() => approvePublish(q)}>Approve</button>
                          <button className="btn-link danger" disabled={busy === `q:${q.slug}`} onClick={() => setDeclining(declining?.slug === q.slug ? null : { slug: q.slug, reason: DECLINE_REASONS[0], note: "" })}>Decline</button>
                        </td>
                      </tr>
                      {declining?.slug === q.slug && (
                        <tr>
                          <td colSpan={6}>
                            <div className="decline-panel">
                              <select value={declining.reason} onChange={(e) => setDeclining({ ...declining, reason: e.target.value })}>
                                {DECLINE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
                                <option value="">Other (write it below)</option>
                              </select>
                              <textarea rows={2} value={declining.note} placeholder={declining.reason ? "Add a note (optional)" : "Reason"}
                                onChange={(e) => setDeclining({ ...declining, note: e.target.value })} />
                              <div>
                                <button className="btn-primary btn-sm danger-btn" disabled={busy === `q:${q.slug}` || (!declining.reason && !declining.note.trim())} onClick={() => rejectPublish(q)}>Decline and email {q.by}</button>{" "}
                                <button className="btn-link" onClick={() => setDeclining(null)}>Cancel</button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            </section>

            <section hidden={tab !== "tournaments"}>
            <h2>Tournaments {sets && <span className="edition-count">{sets.length}</span>}</h2>
            {sets && sets.length > 0 && (
              <div className="cat-toolbar">
                <input className="admin-filter" value={setQuery} onChange={(e) => setSetQuery(e.target.value)}
                  placeholder="Filter by name, slug or owner" aria-label="Filter tournaments" />
                <button className="btn-secondary btn-sm" disabled={!!busy} onClick={rebuildAll}>
                  {busy === "rebuild-all" ? "Rebuilding…" : "Rebuild all stats"}
                </button>
                {rebuildProg && <span className="muted">{rebuildProg}</span>}
              </div>
            )}
            {sets === null ? <Loading /> : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Tournament</th><th>Owner</th><th>Visibility</th>
                      <th className="right">Games</th><th className="right">Teams</th><th className="right">Players</th>
                      <th>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownSets.map((s) => (
                      <tr key={s.slug}>
                        <td>
                          <Link className="link" to={`/set/${s.slug}`}>{s.name}</Link>
                          <div className="muted mono" style={{ fontSize: 12 }}>{s.slug} · {s.scoring} · {formatDate(s.createdAt)}</div>
                        </td>
                        <td className="muted">{s.owner || "—"}<Attestation value={s.attestation} /></td>
                        <td>
                          <select value={s.visibility} disabled={busy === s.slug} onChange={(e) => setVisibility(s, e.target.value as Visibility)}>
                            {VIS.map((v) => <option key={v} value={v}>{v}</option>)}
                          </select>
                          {s.effectiveVisibility !== s.visibility && <span className="muted"> → {s.effectiveVisibility}</span>}
                        </td>
                        <td className="right mono">{s.numGames}</td>
                        <td className="right mono">{s.numTeams}</td>
                        <td className="right mono">{s.numPlayers}</td>
                        <td className="admin-actions">
                          <Link className="link" to={`/set/${s.slug}`}>View</Link>
                          {isAdmin && <button className="btn-link" disabled={busy === s.slug} title="Packets, game QBJs and MODAQ roster as a zip"onClick={() => exportModaq(s)}>Export</button>}
                          <button className="btn-link" disabled={busy === s.slug} onClick={() => rebuild(s)}>Rebuild</button>
                          <button className="btn-link danger" disabled={busy === s.slug} onClick={() => del(s)}>Delete</button>
                        </td>
                      </tr>
                    ))}
                    {shownSets.length === 0 && <tr><td colSpan={7} className="muted">{sets.length ? "No tournaments match." : "No tournaments."}</td></tr>}
                  </tbody>
                </table>
              </div>
            )}

            </section>

            {isAdmin && (
              <>
                <section hidden={tab !== "import"}>
                  <h2>Import from local files (recommended)</h2>
                  <LocalImport />

                  <h2 className="admin-h2-gap">Scrape from a Buzzpoints site</h2>
                  <BulkImport />

                  <h2 className="admin-h2-gap">Missing bonus text</h2>
                  <BundledFills />
                  <BonusTextRepair />
                </section>

                <section hidden={tab !== "backup"}>
                  <h2>Backup &amp; restore</h2>
                  <BackupPanel sets={(sets ?? []).map((s) => ({ slug: s.slug, name: s.name }))} />
                </section>

                <section hidden={tab !== "users"}>
                <h2>Users {users && <span className="edition-count">{users.length}</span>}</h2>
                {users === null ? <Loading /> : (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead><tr><th>Email</th><th>Name</th><th>Joined</th><th>Role</th><th>Actions</th></tr></thead>
                      <tbody>
                        {users.map((u) => {
                          const self = u.email === user;
                          return (
                            <tr key={u.email}>
                              <td className="mono">{u.email}</td>
                              <td>{u.name}{u.institution ? <span className="muted"> · {u.institution}</span> : null}</td>
                              <td className="muted">{formatDate(u.createdAt)}</td>
                              <td>
                                <select value={u.role} disabled={busy === `u:${u.email}` || self} onChange={(e) => changeRole(u, e.target.value as Role)}>
                                  {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
                                </select>
                              </td>
                              <td className="admin-actions">
                                <button className="btn-link danger" disabled={busy === `u:${u.email}` || self} onClick={() => deleteAccount(u)}>Delete</button>
                              </td>
                            </tr>
                          );
                        })}
                        {users.length === 0 && <tr><td colSpan={5} className="muted">No accounts.</td></tr>}
                      </tbody>
                    </table>
                  </div>
                )}

                <h2 className="admin-h2-gap">Name blocklist</h2>
                <textarea
                  className="blocklist-input"
                  rows={6}
                  value={blocklist}
                  placeholder="one banned word per line"
                  onChange={(e) => { setBlocklist(e.target.value); setBlocklistDirty(true); }}
                />
                <div>
                  <button className="btn-primary btn-sm" disabled={busy === "blocklist" || !blocklistDirty} onClick={saveBlocklist}>
                    {busy === "blocklist" ? "Saving…" : "Save blocklist"}
                  </button>
                </div>
                </section>
              </>
            )}
          </>
        )}
      </main>
    </div>
  );
}
