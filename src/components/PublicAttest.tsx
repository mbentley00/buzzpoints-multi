// What someone vouches for before a set goes (or is scheduled to go) public.
// The server refuses the request without both.
export interface Attest { editor: boolean; clear: boolean }
export const NO_ATTEST: Attest = { editor: false, clear: false };
export const attested = (a: Attest) => a.editor && a.clear;

export function PublicAttest({ value, onChange }: { value: Attest; onChange: (a: Attest) => void }) {
  return (
    <div className="field public-attest">
      <label className="field-inline">
        <input type="checkbox" checked={value.editor} onChange={(e) => onChange({ ...value, editor: e.target.checked })} />
        <span>I'm the set's head editor, or have the head editor's permission.</span>
      </label>
      <label className="field-inline">
        <input type="checkbox" checked={value.clear} onChange={(e) => onChange({ ...value, clear: e.target.checked })} />
        <span>The set is clear for everyone, including people who haven't played it yet.</span>
      </label>
    </div>
  );
}
