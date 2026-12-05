import { useQuery } from "@tanstack/react-query";

/**
 * Who is signed in, shared by every page.
 *
 * This file used to also hold Emburse's whole data shape — expense
 * reports, lines, policy flags, the reports/config queries. Emburse was
 * removed (its code lives on in the `archive/emburse` branch); this is
 * what MOJO Partners itself needs from here.
 */
export type SessionUser = { id: string; email: string; name: string; exp: number; isAdmin?: boolean };

export type AuthResponse = {
  user: SessionUser | null;
  authConfigured: boolean;
  isAdmin: boolean;
  /** The account owner, pinned in configuration. Narrower than isAdmin. */
  isOwner?: boolean;
  /** Set only while an admin is looking through somebody else's eyes. */
  viewingAs?: { real: string; viewed: string } | null;
  /**
   * May this identity use MOJO Partners at all?
   *
   * Judged on the REAL person: a view changes whose data is on screen,
   * never whether the account itself is assigned.
   */
  hasAccess?: boolean;
};

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: "application/json" } });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export function useAuth() {
  return useQuery({
    queryKey: ["auth"],
    queryFn: () => get<AuthResponse>("/api/auth/user"),
    // Re-check on focus: a session can lapse while the tab sits open.
    refetchOnWindowFocus: true,
    staleTime: 60_000,
  });
}
