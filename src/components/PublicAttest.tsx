// What someone says about themselves before a set goes (or is scheduled to go)
// public. The server refuses the request without it.
import { ATTEST_ROLES, AttestRole, PublicAttestation, attestationText } from "../../api/_lib/attest";

export interface Attest { name: string; role: AttestRole | ""; editorName: string; clear: boolean }
export const NO_ATTEST: Attest = { name: "", role: "", editorName: "", clear: false };
export const attested = (a: Attest) =>
  !!a.name.trim() && !!a.role && (a.role !== "permission" || !!a.editorName.trim()) && a.clear;

const OPTIONS: Record<AttestRole, string> = { ...ATTEST_ROLES, permission: "I have permission from a named editor" };

export function PublicAttest({ value, onChange }: { value: Attest; onChange: (a: Attest) => void }) {
  return (
    <div className="public-attest">
      <label className="field">
        <span>Your name</span>
        <input type="text" maxLength={120} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} />
      </label>
      <label className="field">
        <span>Your relationship to the set</span>
        <select value={value.role} onChange={(e) => onChange({ ...value, role: e.target.value as Attest["role"] })}>
          <option value="" disabled>Choose…</option>
          {Object.entries(OPTIONS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
      {value.role === "permission" && (
        <label className="field">
          <span>Editor who gave permission</span>
          <input type="text" maxLength={120} value={value.editorName} onChange={(e) => onChange({ ...value, editorName: e.target.value })} />
        </label>
      )}
      <label className="field-inline">
        <input type="checkbox" checked={value.clear} onChange={(e) => onChange({ ...value, clear: e.target.checked })} />
        <span>The set is clear for everyone, including people who haven't played it yet.</span>
      </label>
    </div>
  );
}

export function Attestation({ value }: { value?: PublicAttestation }) {
  return value ? <div className="attestation">{attestationText(value)}</div> : null;
}
