import { useEffect, useRef, useState } from "react";
import { NavLink, Link, Outlet, useParams, useLocation, useOutletContext } from "react-router-dom";
import { useSetJson, useIndex, isRevealed, setRevealed, clearSetCache, refreshIndex, isContentRedacted, useSetEpoch } from "../data";
import { Meta, SetCtx } from "../types";
import { useAuth } from "../auth";
import { Loading, ErrorBox, AuthNav } from "./Common";
import { warningText } from "./SourceFiles";
import { byLabel, roundLabel } from "../util";
import { useKlaxonOn } from "../klaxon";

// Child pages read the set context (meta + ownership + scope) through this hook.
export function useSetCtx(): SetCtx {
  return useOutletContext<SetCtx>();
}

// Map the current scope to a data path. "all" = combined (top level); an edition
// id = editions/<id>/; "tag:<slug>" = a round-tag phase under tags/<slug>/.
export function scopedPath(scope: string, file: string): string {
  if (!scope || scope === "all") return file;
  if (scope.startsWith("tag:")) return `tags/${scope.slice(4)}/${file}`;
  return `editions/${scope}/${file}`;
}

// Load a per-set data file scoped to the currently-selected edition/phase.
export function useScopedJson<T>(file: string, nonce = 0) {
  const { slug, scope } = useOutletContext<SetCtx>();
  return useSetJson<T>(slug, file ? scopedPath(scope, file) : "", nonce);
}

// The page name a set's URL section gets in the browser tab ("" = Overview).
const SECTION_TITLES: Record<string, string> = {
  "": "Overview", team: "Teams", player: "Players", scoreboard: "Scoreboard", standard: "Traditional Stat Report",
  editions: "Editions", packet: "Packets", tossup: "Tossups", bonus: "Bonuses", "bonus-order": "Bonus order",
  category: "Categories", tags: "Tags", "buzzer-races": "Buzzer races", "first-sentence": "First sentence",
  klaxon: "Klaxon", discussion: "Forum", settings: "Settings", requests: "Requests",
};

// The pages under a set, grouped as the header shows them. The set's home page
// lists the same groups, so the two can't drift apart.
export interface NavItem { to: string; label: string; badge?: number; badgeTitle?: string }
export interface NavGroup { label: string; items: NavItem[] }
export function setNav(meta: Meta, base: string, o: { hasEditions: boolean; isOwner: boolean; forum?: boolean; forumUnread?: number; pendingAccess?: number; klaxonOn?: boolean }): NavGroup[] {
  const n = (k: number, one: string, many = one + "s") => `${k} ${k === 1 ? one : many}`;
  const groups: NavGroup[] = [
    {
      label: "Results",
      items: [
        // A shootout's "teams" are its players — one page for them is enough.
        ...(meta.individual ? [] : [{ to: `${base}/team`, label: "Teams" }]),
        { to: `${base}/player`, label: "Players" },
        { to: `${base}/scoreboard`, label: "Scoreboard" },
        { to: `${base}/standard`, label: "Traditional Stat Report" },
        ...(o.hasEditions ? [{ to: `${base}/editions`, label: "Editions" }] : []),
      ],
    },
    {
      label: "Questions",
      items: [
        { to: `${base}/packet`, label: "Packets" },
        { to: `${base}/tossup`, label: "Tossups" },
        ...(meta.hasBonuses ? [{ to: `${base}/bonus`, label: "Bonuses" }] : []),
        { to: `${base}/category`, label: "Categories" },
        // Only once the owner has marked a metadata field as a tag.
        ...(meta.hasTags ? [{ to: `${base}/tags`, label: "Tags" }] : []),
      ],
    },
    {
      label: "Buzzes",
      items: [
        { to: `${base}/buzzer-races`, label: "Buzzer races" },
        { to: `${base}/first-sentence`, label: "First sentence" },
        // Klaxon logs record every press; a viewer who switched it off sees it marked.
        ...(meta.hasKlaxon ? [{ to: `${base}/klaxon`, label: o.klaxonOn === false ? "Klaxon (off)" : "Klaxon" }] : []),
      ],
    },
  ];
  // Only once the owner has opened it.
  if (o.forum) {
    groups.push({ label: "Forum", items: [{ to: `${base}/discussion`, label: "Forum", badge: o.forumUnread || 0, badgeTitle: n(o.forumUnread || 0, "new post") }] });
  }
  if (o.isOwner) {
    groups.push({
      label: "Manage",
      items: [
        { to: `${base}/settings`, label: "Settings", badge: o.pendingAccess || 0, badgeTitle: `${n(o.pendingAccess || 0, "access request")} waiting` },
        { to: `${base}/requests`, label: "Corrections" },
        ...(o.hasEditions ? [] : [{ to: `${base}/editions`, label: "Editions" }]),
      ],
    });
  }
  return groups;
}

// One header group: a plain link when it holds a single page, else a menu.
function NavMenu({ group }: { group: NavGroup }) {
  const loc = useLocation();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement | null>(null);
  const active = group.items.some((i) => loc.pathname === i.to || loc.pathname.startsWith(i.to + "/"));
  const badge = group.items.reduce((a, i) => a + (i.badge || 0), 0);
  useEffect(() => setOpen(false), [loc.pathname, loc.search]);
  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
  }, [open]);
  const badgeEl = badge > 0 && <span className="badge-new" title={group.items.find((i) => i.badge)?.badgeTitle}>{badge}</span>;
  if (group.items.length === 1) {
    const i = group.items[0];
    return <NavLink to={i.to} className={({ isActive }) => "nav-group-btn" + (isActive ? " active" : "")}>{i.label}{badgeEl}</NavLink>;
  }
  return (
    <div className="nav-group" ref={ref}>
      <button type="button" className={"nav-group-btn" + (active ? " active" : "")} aria-expanded={open} aria-haspopup="true" onClick={() => setOpen((v) => !v)}>
        {group.label}{badgeEl} <span aria-hidden="true" className="nav-caret">▾</span>
      </button>
      {open && (
        <div className="nav-menu">
          {group.items.map((i) => (
            <NavLink key={i.to} to={i.to} className={({ isActive }) => (isActive ? "active" : "")}>
              {i.label}{!!i.badge && <span className="badge-new" title={i.badgeTitle}>{i.badge}</span>}
            </NavLink>
          ))}
        </div>
      )}
    </div>
  );
}

export function SetLayout() {
  const { slug = "" } = useParams();
  const loc = useLocation();
  const { data: index } = useIndex();
  const { user, isAdmin, loading: authLoading } = useAuth();

  const entry = index?.sets.find((s) => s.slug === slug);
  const [scope, setScope] = useState("all");
  // Refetch after a repair. The warning banners below are read from this meta,
  // and this layout outlives every page under it, so without following the
  // cache epoch an owner who had just fixed the thing a banner was complaining
  // about went on being told to fix it until they reloaded the page.
  const epoch = useSetEpoch();
  const { data: meta, error, loading } = useSetJson<Meta>(slug, scopedPath(scope, "meta.json"), epoch);

  const owner = entry?.owner ?? null;
  // Co-owners manage the set alongside its creator, so every owner-gated tab and
  // control treats them the same. `coOwners` only comes back to owners.
  const isOwner = !!user && (user === owner || (entry?.coOwners ?? []).includes(user));
  const editions = entry?.editions ?? meta?.editions ?? [];
  const hasEditions = editions.length > 1;
  const tags = entry?.tags ?? [];
  const hasScopes = hasEditions || tags.length > 0;
  // The owner can close the correction queue; absent on older index entries,
  // which means it was never closed.
  const allowRequests = entry?.allowRequests !== false;
  const pendingAccess = isOwner ? entry?.pendingAccess ?? 0 : 0;
  // Tab title: the section, then the tournament. A player, team, tossup or bonus
  // page names its own subject instead (it runs first, and this stands aside).
  const seg = loc.pathname.split("/").slice(3).filter(Boolean);
  const ownTitle = seg.length > 1 && ["player", "team", "tossup", "bonus"].includes(seg[0]);
  const setName = entry?.name ?? meta?.setName;
  const section = seg[0] === "category" && seg[3] === "players" ? "Category players" : SECTION_TITLES[seg[0] ?? ""];
  useEffect(() => {
    if (!ownTitle && setName) document.title = [section, setName, "Buzzpoints.org"].filter(Boolean).join(" · ");
  }, [ownTitle, section, setName]);
  const ctx: SetCtx = { meta: meta as Meta, slug, scope, editions, owner, isOwner, user, allowRequests, level: entry?.level, tdLink: entry?.tdLink, difficulty: entry?.difficulty, combinedFrom: entry?.combinedFrom, tags, tournamentDate: entry?.tournamentDate, forum: !!entry?.forum, forumUnread: entry?.forumUnread ?? 0, pendingAccess };
  // A player's or a team's id is assigned per aggregation scope: ids are handed
  // out in name order over whoever appears in THAT scope, so p25 in the combined
  // file and p25 in one edition's file are simply different people (checked on a
  // real set: of one edition's 22 team ids, not one referred to the same team as
  // the combined file, and the team being viewed wasn't in that edition at all).
  // Switching scope on one of these pages therefore can't filter it — it silently
  // swaps in somebody else, or 404s. So don't offer it: the page keeps whichever
  // scope it was opened from, and names the editions involved on the page itself.
  const idScopedPage = /\/(player|team)\/[^/]+$/.test(loc.pathname);
  const denied = !!error && /\b(401|403)\b/.test(error);
  const [reqState, setReqState] = useState<"idle" | "sending" | "sent" | "error">("idle");
  // A request already waiting on the owner: when it was filed, and whether a reminder can go yet.
  const [reqAt, setReqAt] = useState<string | null>(null);
  const [canRemind, setCanRemind] = useState(false);
  const [reminded, setReminded] = useState(false);
  const [reqMsg, setReqMsg] = useState("");
  const [reqRole, setReqRole] = useState("");
  const [reqTeam, setReqTeam] = useState("");
  const [adminReqOpen, setAdminReqOpen] = useState(false);
  async function requestAccess() {
    if (!reqRole || !reqTeam.trim()) {
      setReqState("error"); setReqMsg("Select a role and enter your team.");
      return;
    }
    setReqState("sending"); setReqMsg("");
    try {
      const r = await fetch("/api/manage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug, op: "request-access", role: reqRole, team: reqTeam.trim() }) });
      const d = await r.json().catch(() => ({}));
      // The server says we're already in: what we're showing is stale, so
      // fetch again rather than ask for access we have.
      if (r.status === 400 && /already have access/i.test(d.error || "")) {
        clearSetCache(slug); refreshIndex(); setReqState("idle");
        return;
      }
      if (!r.ok) throw new Error(d.error || `Failed (${r.status})`);
      setReqState("sent");
      setReqAt(d.at || new Date().toISOString());
    } catch (e) { setReqState("error"); setReqMsg(String((e as Error).message || e)); }
  }
  async function remindOwner() {
    setReminded(false);
    const r = await fetch("/api/manage", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug, op: "request-access" }) });
    const d = await r.json().catch(() => ({}));
    if (r.ok && d.reminded) { setReminded(true); setCanRemind(false); }
  }

  // Say content is hidden only when the server actually hid it. Every earlier
  // version of this re-derived the answer on the client — from visibility and
  // ownership, then from the index's hasAccess — and a derived answer can
  // disagree with the bytes on screen: join a set and the index snapshot behind
  // the notice still says you're an outsider. /api/data now reports what it did,
  // so this reads the fact instead of predicting it. Gated on `meta` because
  // that report only exists once a response has come back.
  const redactedForAdmin = isAdmin && !!meta && isContentRedacted(slug) && !isRevealed(slug);
  const asking = !!user && (redactedForAdmin || denied);
  useEffect(() => {
    if (!asking) return;
    let live = true;
    fetch(`/api/manage?slug=${encodeURIComponent(slug)}&op=my-request`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (!live || !d?.pending) return;
        setReqState("sent"); setReqAt(d.at);
        setCanRemind(Date.now() - (Date.parse(d.remindedAt || d.at) || 0) >= 24 * 60 * 60 * 1000);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [asking, slug]);
  const sentNote = (
    <span className="ok-msg">
      Access requested{reqAt ? ` ${new Date(reqAt).toLocaleDateString()}` : ""}.
      {reminded ? " Reminder sent." : canRemind ? <>{" "}<button className="btn-link" onClick={remindOwner}>Remind the owner</button></> : null}
    </span>
  );
  const reveal = () => {
    if (window.confirm("Reveal hidden question content? This access is recorded.")) {
      setRevealed(slug);
      clearSetCache(slug);
      window.location.reload();
    }
  };

  const requestForm = (
    <>
      <div className="request-form">
        <label className="field">
          <span>Your role</span>
          <select value={reqRole} onChange={(e) => setReqRole(e.target.value)}>
            <option value="">Select a role…</option>
            <option value="player">Player</option>
            <option value="staff">Staff</option>
            <option value="coach">Coach</option>
          </select>
        </label>
        <label className="field">
          <span>Team you were affiliated with</span>
          <input type="text" value={reqTeam} placeholder="e.g. Lincoln High School A" onChange={(e) => setReqTeam(e.target.value)} />
        </label>
        <button className="btn-primary btn-sm" disabled={reqState === "sending"} onClick={requestAccess}>
          {reqState === "sending" ? "Sending…" : "Request access"}
        </button>
      </div>
      {reqState === "error" && <span className="error-inline"> {reqMsg}</span>}
    </>
  );

  const base = `/set/${slug}`;
  const klaxonOn = useKlaxonOn();
  const groups = meta ? setNav(meta, base, { hasEditions, isOwner, forum: !!entry?.forum, forumUnread: entry?.forumUnread, pendingAccess, klaxonOn }) : [];
  // Settings shows the list itself, so the banner would only repeat it there.
  const onSettings = /\/settings(\/|$)/.test(loc.pathname);

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand" title="All tournaments">
            Buzzpoints.org
          </Link>
          {meta?.setName && (
            <NavLink to={base} end className={({ isActive }) => "brand-set" + (isActive ? " active" : "")} title={meta.setName}>
              {meta.setName}
            </NavLink>
          )}
          <Link to="/search" className="nav-link topbar-search">Search across tournaments</Link>
          <div className="topbar-auth"><AuthNav /></div>
          <nav className="nav-groups" aria-label="Tournament sections">
            {meta && (
              <>
                <NavLink to={base} end className={({ isActive }) => "nav-group-btn" + (isActive ? " active" : "")}>Overview</NavLink>
                {groups.map((g) => <NavMenu key={g.label} group={g} />)}
              </>
            )}
          </nav>
        </div>
      </header>
      {hasScopes && !idScopedPage && (
        <div className="editions-bar">
          <span className="muted">Showing</span>
          <select value={scope} onChange={(e) => setScope(e.target.value)}>
            <option value="all">{hasEditions ? "All editions (combined)" : "All rounds"}</option>
            {hasEditions && (
              <optgroup label="Editions">
                {byLabel(editions).map((e) => <option key={e.id} value={e.id}>{e.label}</option>)}
              </optgroup>
            )}
            {tags.length > 0 && (
              <optgroup label="Phases">
                {tags.map((t) => <option key={t.slug} value={`tag:${t.slug}`}>{t.name} ({t.rounds.length} rd{t.rounds.length === 1 ? "" : "s"})</option>)}
              </optgroup>
            )}
          </select>
          {scope !== "all" && <span className="muted">· <button className="btn-link" onClick={() => setScope("all")}>show all</button></span>}
        </div>
      )}
      <main className="content">
        {pendingAccess > 0 && !onSettings && (
          <div className="cat-warn access-warn" role="status">
            <strong>
              {pendingAccess === 1 ? "1 access request waiting." : `${pendingAccess} access requests waiting.`}
            </strong>
            <div className="cat-warn-actions">
              <Link className="btn-primary" to={`${base}/settings?review=access`}>Review requests</Link>
            </div>
          </div>
        )}
        {isOwner && !onSettings && (meta?.roundWarnings?.length ?? 0) > 0 && (
          <div className="cat-warn round-warn" role="status">
            <strong>Some packet rounds don't match their games.</strong>
            <ul className="cat-warn-list">
              {meta!.roundWarnings!.map((w, i) => <li key={i}>{warningText(w)}</li>)}
            </ul>
            <div className="cat-warn-actions">
              <Link className="btn-primary" to={`${base}/settings#rounds`}>Fix round alignment</Link>
            </div>
          </div>
        )}
        {isOwner && !onSettings && (meta?.crossMirrorTeams?.length ?? 0) > 0 && (
          <div className="cat-warn round-warn" role="status">
            <strong>
              {meta!.crossMirrorTeams!.length === 1
                ? "A team played in more than one edition."
                : `${meta!.crossMirrorTeams!.length} teams played in more than one edition.`}
            </strong>
            <p className="muted">Games may be in the wrong edition or counted twice.</p>
            <ul className="cat-warn-list">
              {meta!.crossMirrorTeams!.slice(0, 6).map((t) => <li key={t.name}>{t.name} — {t.editions.join(", ")}</li>)}
              {meta!.crossMirrorTeams!.length > 6 && <li>…and {meta!.crossMirrorTeams!.length - 6} more</li>}
            </ul>
            <div className="cat-warn-actions">
              <Link className="btn-primary" to={`${base}/settings#games`}>Check the games</Link>
            </div>
          </div>
        )}
        {isOwner && !onSettings && (meta?.missingQuestions?.length ?? 0) > 0 && (
          <div className="cat-warn round-warn" role="status">
            <strong>
              {meta!.missingQuestions!.length === 1
                ? "A question was read that isn't in the packets."
                : `${meta!.missingQuestions!.length} questions were read that aren't in the packets.`}
            </strong>
            <p className="muted">Their buzzes and bonus results aren't counted.</p>
            <ul className="cat-warn-list">
              {meta!.missingQuestions!.slice(0, 6).map((m, i) => (
                <li key={i}>
                  {hasEditions && <>{editions.find((e) => e.id === m.editionId)?.label ?? m.editionId}: </>}
                  Round {roundLabel(m.round)}, {m.kind === "bonuses" ? "bonus" : "tossup"} #{m.num} — {m.games} game{m.games === 1 ? "" : "s"}
                  {m.kind !== "bonuses" && `, ${m.buzzes} buzz${m.buzzes === 1 ? "" : "es"}`}
                  {!!m.matchups?.length && (
                    <span className="muted">
                      {" "}({m.matchups.join("; ")}{m.games > m.matchups.length ? `; +${m.games - m.matchups.length} more` : ""})
                    </span>
                  )}
                </li>
              ))}
              {meta!.missingQuestions!.length > 6 && <li>…and {meta!.missingQuestions!.length - 6} more</li>}
            </ul>
            <div className="cat-warn-actions">
              <Link className="btn-primary" to={`${base}/settings#replacements`}>Map these questions</Link>
            </div>
          </div>
        )}
        {isOwner && !onSettings && (meta?.bonusDiffWarnings?.length ?? 0) > 0 && (
          <div className="cat-warn bndiff-warn" role="status">
            <strong>
              {meta!.bonusDiffWarnings!.length === 1
                ? "One bonus's difficulty marks can't be right."
                : `${meta!.bonusDiffWarnings!.length} bonuses have difficulty marks that can't be right.`}
            </strong>
            <p className="muted">
              Easy/medium/hard stats and <Link to={`${base}/bonus-order`} className="link">Difficulty order</Link> are off.
            </p>
            <div className="cat-warn-actions">
              <Link className="btn-primary" to={`${base}/settings#bonusdiff`}>Fix difficulty marks</Link>
            </div>
          </div>
        )}
        {redactedForAdmin && (
          <div className="caveat admin-reveal">
            <span><strong>Admin view.</strong> Question content is hidden for this {entry?.visibility} tournament.</span>
            <div className="admin-actions">
              {reqState === "sent" ? (
                sentNote
              ) : !adminReqOpen && (
                <button className="btn-primary btn-sm" onClick={() => setAdminReqOpen(true)}>Request access</button>
              )}
              <button className="btn-primary btn-sm" onClick={reveal}>Reveal content</button>
            </div>
            {adminReqOpen && reqState !== "sent" && <div className="admin-request">{requestForm}</div>}
          </div>
        )}
        {loading && <Loading />}
        {denied && !authLoading && (
          <div className="caveat">
            <strong>This tournament is private.</strong>{" "}
            {user ? (
              reqState === "sent" ? (
                sentNote
              ) : (
                <>
                  <div>Request access from the owner.</div>
                  {requestForm}
                </>
              )
            ) : (
              // Not signed in. The old wording ("log in (and be invited)") read
              // as a dead end — the reader has no way to know that asking is
              // possible, or that this very page is where you ask. `reason` is
              // carried so the login page can say what it's for.
              <>
                <div className="request-form">
                  <Link className="btn-primary" to={`/login?next=${encodeURIComponent(loc.pathname + loc.search)}&reason=access`}>Log in to request access</Link>
                  <Link className="link" to={`/login?mode=signup&next=${encodeURIComponent(loc.pathname + loc.search)}&reason=access`}>Create an account</Link>
                </div>
              </>
            )}
          </div>
        )}
        {error && !denied && <ErrorBox error={error} />}
        {meta && <Outlet context={ctx} />}
      </main>
      <footer className="footer">
        <Link to="/" className="link">
          ← All tournaments
        </Link>
      </footer>
    </div>
  );
}
