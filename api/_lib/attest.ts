// Whoever makes a set public, or schedules it to go public, says who they are
// and what their relationship to the set is, and that nobody is still waiting to
// play it.
export const ATTEST_ROLES = {
  "head-editor": "Head editor",
  editor: "Editor",
  permission: "Has permission from a named editor",
} as const;
export type AttestRole = keyof typeof ATTEST_ROLES;

export interface PublicAttestation {
  by: string; // account email
  at: string; // ISO
  name: string;
  role: AttestRole;
  editorName?: string; // who gave permission (role "permission")
}

export const ATTEST_ERROR = "Enter your name and relationship to the set (naming the editor if you have their permission), and confirm the set is clear for everyone.";

const clean = (v: unknown) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, 120) : "");

// The record to keep from a request body's `attest`, or null when incomplete.
export function attestationOf(body: unknown, by: string): PublicAttestation | null {
  const a = (body as { attest?: Record<string, unknown> } | null)?.attest;
  if (!a || a.clear !== true) return null;
  const name = clean(a.name), role = a.role as AttestRole, editorName = clean(a.editorName);
  if (!name || typeof a.role !== "string" || !Object.prototype.hasOwnProperty.call(ATTEST_ROLES, role)) return null;
  if (role === "permission" && !editorName) return null;
  return { by, at: new Date().toISOString(), name, role, ...(role === "permission" ? { editorName } : {}) };
}

export const attestationText = (a: PublicAttestation) =>
  a.role === "permission" ? `${a.name}: permission from ${a.editorName}` : `${a.name}: ${ATTEST_ROLES[a.role].toLowerCase()}`;
