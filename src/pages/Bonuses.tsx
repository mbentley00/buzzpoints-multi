import { useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { useSetCtx, useScopedJson } from "../components/Layout";
import { BonusRow } from "../types";
import { CategoryTag, Html, pct, num, plain, catMatches, roundLabel, primaryAnswer, searchable } from "../util";
import { DataTable, Column } from "../components/DataTable";
import { PageHeader, Loading, ErrorBox, RoundFilter, SearchInput } from "../components/Common";
import { useCategoryFilter, CategoryFilterChip, CategoryLeaderLinks } from "../components/CategoryFilter";

export function Bonuses() {
  const { meta } = useSetCtx();
  const { slug = "" } = useParams();
  const { data, error, loading } = useScopedJson<BonusRow[]>("bonuses.json");
  const [round, setRound] = useState<number | "all">("all");
  const [q, setQ] = useState("");
  const [params, setParams] = useSearchParams();
  const tag = params.get("tag");
  const cat = useCategoryFilter();

  const rows = useMemo(() => {
    let r = data ?? [];
    if (round !== "all") r = r.filter((b) => b.round === round);
    if (cat.values.length) r = r.filter((b) => cat.values.some((v) => catMatches(b.subcategory, v)));
    if (tag) r = r.filter((b) => (b.tags || []).includes(tag));
    if (q.trim()) {
      const n = searchable(q);
      r = r.filter((b) => searchable(b.subcategory).includes(n) || [b.easyAnswer, b.medAnswer, b.hardAnswer].some((a) => a && searchable(plain(a)).includes(n)));
    }
    return r;
  }, [data, round, q, cat.values, tag]);

  const partCell = (answer: string | null, p: number | null) =>
    answer === null ? (
      "—"
    ) : (
      <div className="part-cell">
        <Html html={primaryAnswer(answer)} className="part-answer" />
        <span className="part-pct">{pct(p)}</span>
      </div>
    );

  // A set that doesn't mark difficulties (or marks them on only a few bonuses)
  // would leave Easy/Medium/Hard blank; show its parts in packet order instead.
  const byPart = useMemo(() => {
    const all = data ?? [];
    if (!all.length || !all.every((b) => b.partAnswers)) return false;
    const marked = all.filter((b) => b.easyAnswer !== null && b.medAnswer !== null && b.hardAnswer !== null).length;
    return marked * 2 < all.length;
  }, [data]);
  const nParts = byPart ? Math.max(3, ...(data ?? []).map((b) => b.partAnswers?.length ?? 0)) : 0;
  const partColumns: Column<BonusRow>[] = Array.from({ length: nParts }, (_, i) => ({
    key: `p${i}`,
    label: `Part ${i + 1}`,
    sortVal: (b: BonusRow) => b.partPcts?.[i] ?? -1,
    render: (b: BonusRow) => partCell(b.partAnswers?.[i] ?? null, b.partPcts?.[i] ?? null),
  }));
  const diffColumns: Column<BonusRow>[] = [
    {
      key: "rn",
      label: "Rd/#",
      sortVal: (b) => b.round * 100 + b.num,
      render: (b) => (
        <Link className="mono link" to={`/set/${slug}/bonus/${b.id}`}>
          {roundLabel(b.round)}-{b.num}
        </Link>
      ),
    },
    { key: "category", label: "Category", sortVal: (b) => b.category, render: (b) => <CategoryTag cat={b.category} /> },
    { key: "heard", label: "Heard", align: "right", sortVal: (b) => b.heard, render: (b) => b.heard },
    { key: "ppb", label: "PPB", align: "right", sortVal: (b) => b.ppb, render: (b) => num(b.ppb, 2) },
    { key: "easy", label: "Easy", sortVal: (b) => b.easyPct ?? -1, render: (b) => partCell(b.easyAnswer, b.easyPct) },
    { key: "med", label: "Medium", sortVal: (b) => b.medPct ?? -1, render: (b) => partCell(b.medAnswer, b.medPct) },
    { key: "hard", label: "Hard", sortVal: (b) => b.hardPct ?? -1, render: (b) => partCell(b.hardAnswer, b.hardPct) },
  ];
  const columns = byPart ? [...diffColumns.slice(0, 4), ...partColumns] : diffColumns;

  return (
    <div>
      <PageHeader title="Bonuses" subtitle={`${rows.length} bonuses`}>
        <RoundFilter rounds={meta.rounds} value={round} onChange={setRound} />
        <SearchInput value={q} onChange={setQ} placeholder="Search answer / category" />
        {/* A view of these same bonuses, not a section of its own — the top bar
            has more tabs than it can show already. */}
        <Link className="btn-secondary btn-sm" to={`/set/${slug}/bonus-order`}>
          By difficulty order →
        </Link>
      </PageHeader>
      {cat.active && <CategoryFilterChip label={cat.label} onClear={cat.clear}><CategoryLeaderLinks /></CategoryFilterChip>}
      {tag && (
        <CategoryFilterChip
          label={tag}
          onClear={() => { const n = new URLSearchParams(params); n.delete("tag"); setParams(n, { replace: true }); }}
        />
      )}
      {loading && <Loading />}
      {error && <ErrorBox error={error} />}
      {data && <DataTable rows={rows} columns={columns} initialSort="rn" initialDir="asc" rowKey={(b) => b.id} />}
    </div>
  );
}
