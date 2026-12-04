import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { ALL_ROLES } from "../api/_auth.js";

// Reads the schema file as text. A real-Postgres run of this file was done separately
// (applied twice, grants compared with the live database).
const sql = readFileSync("supabase/migrations/001_auth_foundation.sql", "utf8");
const code = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

describe("001_auth_foundation.sql", () => {
  it("defines exactly the roles the server knows", () => {
    const m = code.match(/create type public\.app_role as enum \(([^)]*)\)/);
    const roles = m[1].split(",").map((r) => r.trim().replace(/'/g, ""));
    expect(roles.sort()).toEqual([...ALL_ROLES].sort());
  });

  it("has row level security on for every table", () => {
    for (const t of ["profiles", "audit_log", "usage_counters"]) {
      expect(code).toMatch(new RegExp(`alter table public\\.${t}\\s+enable row level security`));
    }
  });

  it("gives the browser roles nothing but reading one's own profile", () => {
    expect(code).toMatch(/grant select on public\.profiles to authenticated;/);
    const grants = code.match(/grant [^;]+ to [^;]+;/g).filter((g) => /\b(anon|authenticated)\b/.test(g));
    expect(grants).toEqual(["grant select on public.profiles to authenticated;"]);
    expect(code).toMatch(/revoke all on public\.audit_log\s+from anon, authenticated;/);
    expect(code).toMatch(/revoke all on public\.usage_counters from anon, authenticated;/);
  });

  it("limits a signed-in person to their own profile row", () => {
    expect(code).toMatch(/for select to authenticated\s+using \(id = \(select auth\.uid\(\)\)\)/);
    expect(code.match(/create policy/g)).toHaveLength(1);
  });

  it("lets the server only add to and read the audit log, including no truncate", () => {
    expect(code).toContain("revoke all on public.audit_log from service_role;");
    expect(code).toContain("grant select, insert on public.audit_log to service_role;");
    expect(code).not.toMatch(/grant [^;]*(truncate|delete|update)[^;]* on public\.audit_log/);
  });

  it("blocks update and delete on the audit log", () => {
    expect(code).toMatch(/before update or delete on public\.audit_log/);
    expect(code).toContain("raise exception 'audit_log is append-only");
  });

  it("starts every new account locked: nurse, not verified, not active, must change password", () => {
    expect(code).toContain("role                 public.app_role not null default 'nurse'");
    expect(code).toContain("verified             boolean not null default false");
    expect(code).toContain("active               boolean not null default false");
    expect(code).toContain("must_change_password boolean not null default true");
  });

  it("creates a profile for each new account", () => {
    expect(code).toContain("after insert on auth.users");
    expect(code).toContain("insert into public.profiles (id) values (new.id) on conflict (id) do nothing");
  });

  it("has every column and function the server uses", () => {
    for (const c of ["role", "active", "verified", "must_change_password"]) expect(code).toContain(` ${c} `);
    expect(code).toMatch(/function public\.consume_usage\(p_user_id uuid, p_route text, p_window_seconds integer, p_limit integer\)/);
    for (const c of ["user_id", "role", "action", "route", "ref", "outcome", "detail"]) expect(code).toContain(`  ${c}`);
  });

  it("is safe to run twice", () => {
    expect(code).not.toMatch(/create table (?!if not exists)/);
    expect(code).not.toMatch(/create index (?!if not exists)/);
    expect(code).not.toMatch(/create (?!or replace )function/);
    expect(code).not.toMatch(/\bdrop table\b|\bdrop type\b|\btruncate table\b|\bdelete from public\.(profiles|audit_log)/);
  });

  it("every function pins its search path", () => {
    const fns = code.match(/create or replace function[\s\S]*?\$function\$;/g);
    expect(fns).toHaveLength(5);
    for (const f of fns) expect(f).toContain("set search_path to ''");
  });
});
