import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useIndex } from "../data";
import { useAuth } from "../auth";
import { SetEntry, TOURNAMENT_LEVELS, levelLabel, difficultyLabel } from "../types";
import { Loading, ErrorBox, AuthNav, SearchInput } from "../components/Common";
import { formatDate, relativeTime, searchable } from "../util";
import { useDocTitle } from "../title";

// Access groups for the listing, ordered top → bottom.
// "Restricted", not "Invite-only": this group is about the VIEWER's access, and
// calling it invite-only put the word next to a per-set "Listed" badge that means
// something narrower, which read as two names for one thing.
const GROUP_LABELS = [
  "Your tournaments & shared with you",
  "Public tournaments",
  "Restricted",
];
// 0 = owned or granted access, 1 = public, 2 = invite-only without access yet.
function groupOf(s: SetEntry, user: string | null): 0 | 1 | 2 {
  const isPublic = (s.visibility ?? "public") === "public";
  const owned = !!user && (s.owner === user || (s.coOwners ?? []).includes(user));
  if (owned || (s.hasAccess && !isPublic)) return 0;
  if (isPublic) return 1;
  return 2;
}

// The badge says which visibility the OWNER chose, in the same words the Settings
// dropdown uses — "Private" is hidden from this list entirely, "Listed" is shown
// to everyone but needs an invite to open.
const VisBadge = ({ s }: { s: SetEntry }) =>
  s.visibility && s.visibility !== "public" ? (
    <span
      className={`vis-badge vis-${s.visibility}`}
      title={s.visibility === "private"
        ? "Hidden from this list"
        : "Viewing needs an invite"}
    >
      {s.visibility === "private" ? "Private" : "Listed"}
    </span>
  ) : null;

// A private set is invisible to everyone but its owner, its invitees and admins.
// When an admin is the only reason it's on screen, say so — otherwise this section
// looks far busier to them than it does to the public.
const AdminOnlyBadge = ({ s, isAdmin }: { s: SetEntry; isAdmin: boolean }) =>
  isAdmin && s.visibility === "private" && !s.hasAccess ? (
    <span className="vis-badge vis-adminonly" title="Visible to admins only">admin view</span>
  ) : null;

// Short labels for the scoring filter; mirrors api/_lib/scoring.ts ids.
const SCORING_LABELS: Record<string, string> = {
  ACF: "ACF", mACF: "mACF", PACE: "PACE", SUPERPOWER: "Super-power",
};
const scoringLabel = (id: string) => SCORING_LABELS[id] ?? id;

// How many of your own tournaments show before "Show all".
const MINE_CAP = 5;

type Sort = "new" | "old" | "played-new" | "played-old" | "name" | "games";

// A tournament date is a calendar day with no time zone; read it as local so
// "2024-03-02" doesn't show as March 1 west of Greenwich.
const playedLabel = (d: string) => {
  const [y, m, day] = d.split("-").map(Number);
  return new Date(y, m - 1, day).toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
};
// Sets with no known date sort after every dated one, whichever way it runs.
const byPlayed = (a: SetEntry, b: SetEntry, dir: 1 | -1) => {
  const x = a.tournamentDate || "", y = b.tournamentDate || "";
  if (!x || !y) return x ? -1 : y ? 1 : 0;
  return dir * x.localeCompare(y);
};

export function Landing() {
  useDocTitle();
  const { data, error, loading } = useIndex();
  const { user, isAdmin } = useAuth();
  const sets = data?.sets ?? [];

  const [q, setQ] = useState("");
  const [scoring, setScoring] = useState<string>("all");
  const [vis, setVis] = useState<string>("all");
  const [lvl, setLvl] = useState<string>("all");
  const [sort, setSort] = useState<Sort>("new");
  const [mineOpen, setMineOpen] = useState(false);

  // Scoring formats actually present, so the filter only offers real options.
  const scoringOpts = useMemo(
    () => [...new Set(sets.map((s) => s.scoring).filter(Boolean))].sort(),
    [sets]
  );
  // Only worth showing a visibility filter when some non-public sets are visible.
  const hasNonPublic = useMemo(() => sets.some((s) => s.visibility && s.visibility !== "public"), [sets]);
  const levelOpts = useMemo(() => TOURNAMENT_LEVELS.filter((l) => sets.some((s) => s.level === l.id)), [sets]);

  const filtered = useMemo(() => {
    const needle = searchable(q.trim());
    let r = sets.filter((s) => {
      if (needle && !searchable(s.name).includes(needle)) return false;
      if (scoring !== "all" && s.scoring !== scoring) return false;
      if (vis !== "all" && (s.visibility ?? "public") !== vis) return false;
      if (lvl !== "all" && s.level !== lvl) return false;
      return true;
    });
    r = [...r].sort((a, b) => {
      const g = groupOf(a, user) - groupOf(b, user); // keep access groups contiguous
      if (g !== 0) return g;
      switch (sort) {
        case "name": return a.name.localeCompare(b.name);
        case "games": return b.numGames - a.numGames;
        case "played-new": return byPlayed(a, b, -1) || (b.createdAt || "").localeCompare(a.createdAt || "");
        case "played-old": return byPlayed(a, b, 1) || (a.createdAt || "").localeCompare(b.createdAt || "");
        case "old": return (a.createdAt || "").localeCompare(b.createdAt || "");
        case "new":
        default: return (b.createdAt || "").localeCompare(a.createdAt || "");
      }
    });
    return r;
  }, [sets, q, scoring, vis, lvl, sort, user]);

  const showControls = data && !data.needsSetup && sets.length > 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="topbar-inner">
          <Link to="/" className="brand">
            Buzzpoints.org
          </Link>
          <nav className="nav">
            <Link to="/search" className="nav-link">
              Search across tournaments
            </Link>
            <Link to="/new" className="nav-link active">
              + New tournament
            </Link>
          </nav>
          <div className="topbar-auth"><AuthNav /></div>
        </div>
      </header>
      <main className="content">
        <div className="hero">
          <h1>Buzzpoints.org</h1>
          <p>
            <Link to="/about" className="link">About</Link>
          </p>
        </div>
        <div className="page-header">
          <div>
            <h2 style={{ margin: 0 }}>Tournaments</h2>
            {showControls && (
              <p className="subtitle">
                {filtered.length === sets.length
                  ? `${sets.length} ${sets.length === 1 ? "tournament" : "tournaments"}`
                  : `${filtered.length} of ${sets.length} match`}
              </p>
            )}
          </div>
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            {sets.filter((s) => s.owns && s.kind !== "results").length >= 2 && (
              <Link to="/combine" className="link">Combine your tournaments</Link>
            )}
            <Link to="/new" className="btn-primary">
              Create new
            </Link>
          </div>
        </div>

        {showControls && (
          <div className="list-controls">
            <SearchInput value={q} onChange={setQ} placeholder="Search tournaments" />
            {scoringOpts.length > 1 && (
              <label className="filter">
                Scoring:{" "}
                <select value={scoring} onChange={(e) => setScoring(e.target.value)}>
                  <option value="all">All</option>
                  {scoringOpts.map((id) => (
                    <option key={id} value={id}>{scoringLabel(id)}</option>
                  ))}
                </select>
              </label>
            )}
            {levelOpts.length > 1 && (
              <label className="filter">
                Type:{" "}
                <select value={lvl} onChange={(e) => setLvl(e.target.value)}>
                  <option value="all">All</option>
                  {levelOpts.map((l) => (
                    <option key={l.id} value={l.id}>{l.label}</option>
                  ))}
                </select>
              </label>
            )}
            {hasNonPublic && (
              <label className="filter">
                Visibility:{" "}
                <select value={vis} onChange={(e) => setVis(e.target.value)}>
                  <option value="all">All</option>
                  <option value="public">Public</option>
                  <option value="listed">Listed</option>
                  <option value="private">Private</option>
                </select>
              </label>
            )}
            <label className="filter">
              Sort:{" "}
              <select value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                <option value="new">Recently added</option>
                <option value="old">First added</option>
                <option value="played-new">Tournament date (newest)</option>
                <option value="played-old">Tournament date (oldest)</option>
                <option value="name">Name</option>
                <option value="games">Most games</option>
              </select>
            </label>
          </div>
        )}

        {loading && <Loading />}
        {error && <ErrorBox error={error} />}
        {data?.needsSetup && (
          <div className="caveat">
            <strong>Data store not connected.</strong> Connect a Vercel Blob store
            to <code>buzzpoints-multi</code>, then redeploy.
          </div>
        )}
        {data && !data.needsSetup && sets.length === 0 && (
          <p className="muted">No tournaments yet.</p>
        )}
        {showControls && filtered.length === 0 && (
          <p className="muted">No matches.</p>
        )}
        {/* Every public match is rendered — no paging. The list is the main way
            people find a tournament, and a browser's own Ctrl+F only searches
            what's in the page, so anything behind a "show more" button is
            invisible to it. Only your own group folds to its MINE_CAP newest. */}
        {filtered.length > 0 && (() => {
          const renderRow = (s: SetEntry) => (
            <Link key={s.slug} to={`/set/${s.slug}`} className="set-row">
              <span className="set-row-name">
                {s.name}
                <VisBadge s={s} />
                <AdminOnlyBadge s={s} isAdmin={isAdmin} />
                {s.editions && s.editions.length > 1 && <span className="edition-count">{s.editions.length} editions</span>}
                {!!s.forumUnread && <span className="badge-new" title={`${s.forumUnread} new forum post${s.forumUnread === 1 ? "" : "s"}`}>{s.forumUnread} new</span>}
                {!!s.pendingAccess && (
                  <span className="badge-new" title={`${s.pendingAccess} access request${s.pendingAccess === 1 ? "" : "s"} waiting`}>
                    {s.pendingAccess} request{s.pendingAccess === 1 ? "" : "s"}
                  </span>
                )}
              </span>
              <span className="set-row-meta">
                {s.tournamentDate && <span className="set-row-level" title="First played">{playedLabel(s.tournamentDate)}</span>}
                {s.level && <span className="set-row-level">{levelLabel(s.level)}</span>}
                {difficultyLabel(s.level, s.difficulty) && <span className="set-row-level" title="Question difficulty">{difficultyLabel(s.level, s.difficulty)}</span>}
                {s.individual
                  ? <>{s.numGames} rooms · {s.numPlayers} players · {s.rounds} rounds</>
                  : <>{s.numGames} games · {s.numTeams} teams · {s.rounds} rounds</>}
              </span>
              {s.createdAt && (
                <span className="set-row-date" title={`Added ${formatDate(s.createdAt)} — ${new Date(s.createdAt).toLocaleString()}`}>
                  {relativeTime(s.createdAt)}
                </span>
              )}
            </Link>
          );
          const sections = ([0, 1, 2] as const)
            .map((g) => ({ g, items: filtered.filter((s) => groupOf(s, user) === g) }))
            .filter((sec) => sec.items.length);
          // Your own group shows its MINE_CAP most recently added, in the list's
          // order, until expanded. A search shows every match.
          const folds = (g: number, n: number) => g === 0 && n > MINE_CAP && !mineOpen && !q.trim();
          const shown = (g: number, items: SetEntry[]) => {
            if (!folds(g, items.length)) return items;
            const keep = new Set([...items].sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || "")).slice(0, MINE_CAP));
            return items.filter((s) => keep.has(s));
          };
          const list = (g: number, items: SetEntry[]) => (
            <>
              <div className="set-list">{shown(g, items).map(renderRow)}</div>
              {g === 0 && items.length > MINE_CAP && !q.trim() && (
                <button type="button" className="btn-link set-list-more" onClick={() => setMineOpen((o) => !o)}>
                  {mineOpen ? "Show fewer" : `Show all ${items.length}`}
                </button>
              )}
            </>
          );
          // Only label sections once more than one access group is on screen.
          if (sections.length <= 1) return list(sections[0].g, sections[0].items);
          return sections.map((sec) => (
            <section className="set-section" key={sec.g}>
              <h3 className="set-section-title">{GROUP_LABELS[sec.g]}</h3>
              {list(sec.g, sec.items)}
            </section>
          ));
        })()}
      </main>
    </div>
  );
}
