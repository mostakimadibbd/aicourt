// Speaker identity + colour.
//
// Every person in court gets a colour from their ROLE, so the two
// sides, the bench, the witness box and the Clerk are told apart at a
// glance. Witnesses and complainants (there can be many) also get a
// deterministic shade variation from their agent id, so two witnesses
// never share exactly the same colour, and the same person keeps the
// same colour in the Courtroom, the PDF/report and every export.
//
// Colour is never the only identifier: name + role text is always
// shown beside it. Light colours are dark enough to read as text on
// the paper background; dark colours are the same hue lightened for
// the dark theme. In print, words stay near-black and only the
// speaker label, chip and left rule carry the colour.

import type { Agent, Role } from "./types";

export type SpeakerRole = Role | "clerk";

export const ROLE_LABELS: Record<SpeakerRole, string> = {
  judge: "Judge",
  prosecutor: "Prosecutor",
  defense: "Defense Lawyer",
  accused: "Accused",
  complainant: "Complainant / Victim",
  police: "Police Investigator",
  witness: "Witness",
  clerk: "Clerk",
};

export function roleLabel(role: SpeakerRole | string): string {
  return ROLE_LABELS[role as SpeakerRole] ??
    role.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** The person's own name where known, else their cast label. */
export function speakerName(agent: Pick<Agent, "label" | "personName">): string {
  return agent.personName?.trim() || agent.label;
}

interface Hsl { h: number; s: number; l: number }

// One hue family per role. No pink/purple; the Clerk stays neutral.
const ROLE_BASE: Record<SpeakerRole, Hsl> = {
  judge:       { h: 350, s: 58, l: 27 }, // oxblood — the bench
  prosecutor:  { h:  22, s: 74, l: 34 }, // burnt orange — prosecution
  defense:     { h: 218, s: 68, l: 37 }, // blue — defence
  accused:     { h: 188, s: 72, l: 29 }, // teal — the accused
  complainant: { h: 143, s: 56, l: 24 }, // green — complainant/victim
  police:      { h: 216, s: 17, l: 33 }, // slate — police investigator
  witness:     { h:  76, s: 58, l: 25 }, // olive — witnesses
  clerk:       { h:  36, s: 10, l: 38 }, // warm grey — Clerk/releases
};

// Roles with several people get a per-person shade from the agent id.
const SHADED_ROLES: ReadonlySet<SpeakerRole> = new Set(["witness", "complainant"]);

function hashId(id: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

function hslToHex({ h, s, l }: Hsl): string {
  const sn = s / 100, ln = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = sn * Math.min(ln, 1 - ln);
  const f = (n: number) =>
    ln - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)));
  const to = (n: number) =>
    Math.round(255 * f(n)).toString(16).padStart(2, "0");
  return `#${to(0)}${to(8)}${to(4)}`;
}

const css = ({ h, s, l }: Hsl) => `hsl(${h} ${s}% ${l}%)`;

export interface SpeakerColor {
  /** Colour for light/paper backgrounds (also the print colour). */
  light: string;
  /** Same hue, lightened for dark backgrounds. */
  dark: string;
  /** Hex of `light`, for Word (.docx) runs. */
  hex: string;
  /** Hex of `dark`. */
  hexDark: string;
}

/**
 * Deterministic colour for one speaker. Same role + id always gives
 * the same colour, in every screen and every export format.
 */
export function speakerColor(role: SpeakerRole, agentId: string | null): SpeakerColor {
  const base = ROLE_BASE[role] ?? ROLE_BASE.clerk;
  let { h, s, l } = base;
  if (agentId && SHADED_ROLES.has(role)) {
    const hash = hashId(agentId);
    h = (h + ((hash % 9) - 4) * 3 + 360) % 360;       // ±12° around the role hue
    l = l - ((hash >>> 5) % 3) * 3;                    // 0/-3/-6: never lighter
    s = Math.max(38, Math.min(72, s + (((hash >>> 9) % 4) - 1) * 4));
  }
  const light: Hsl = { h, s, l };
  const dark: Hsl = { h, s: Math.max(32, s - 14), l: 72 };
  return {
    light: css(light), dark: css(dark),
    hex: hslToHex(light), hexDark: hslToHex(dark),
  };
}

export function agentColor(agent: Pick<Agent, "id" | "role">): SpeakerColor {
  return speakerColor(agent.role, agent.id);
}

export const CLERK_COLOR: SpeakerColor = speakerColor("clerk", null);
