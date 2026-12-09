-- dw_app: the login Cloudflare Hyperdrive uses for the Workers. Data access only (no DDL, no role management).
--
-- Idempotent. Run as dw_admin (the migration owner) AFTER migrations: `pnpm --filter @democracy-watch/database
-- app-role`. Objects dw_admin creates later (new tables, sequences, even new schemas) are covered by the
-- database-wide default privileges at the end. Re-running is harmless and also repairs anything granted by hand.
--
-- The password is NOT set here. The parameter group logs every DDL statement (log_statement=ddl), so a plaintext
-- `ALTER ROLE ... PASSWORD 'x'` would land in the RDS logs. Set it with a client-side SCRAM-SHA-256 verifier
-- instead (what psql's \password does): only the salted hash is ever sent or logged. The plaintext lives in the
-- Secrets Manager secret `democracy-watch/dw_app` (DataStack) and in the Hyperdrive config.

DO $$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'dw_app') THEN
    CREATE ROLE dw_app LOGIN;
  END IF;
END $$;

-- Least privilege on the role itself, re-asserted on every run. (SUPERUSER, REPLICATION and BYPASSRLS default to
-- off, and only a true superuser may even name them in ALTER ROLE, which RDS's dw_admin is not.)
ALTER ROLE dw_app NOCREATEDB NOCREATEROLE INHERIT LOGIN;
-- Guards for a db.t4g.micro. Hyperdrive caps a query at 60 s; fail sooner and free the connection.
ALTER ROLE dw_app SET statement_timeout = '30s';
ALTER ROLE dw_app SET idle_in_transaction_session_timeout = '60s';
ALTER ROLE dw_app SET lock_timeout = '10s';

GRANT CONNECT ON DATABASE democracy_watch TO dw_app;

-- Everything that exists now.
DO $$
DECLARE s text;
BEGIN
  FOR s IN SELECT nspname FROM pg_namespace
           WHERE nspname NOT LIKE 'pg\_%' AND nspname <> 'information_schema'
           ORDER BY nspname LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO dw_app', s);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO dw_app', s);
    -- USAGE covers nextval() (serial/identity defaults); no UPDATE, so no setval().
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO dw_app', s);
  END LOOP;
END $$;

-- Everything dw_admin creates from now on, in any schema, including schemas that don't exist yet.
ALTER DEFAULT PRIVILEGES FOR ROLE dw_admin GRANT USAGE ON SCHEMAS TO dw_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dw_admin GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO dw_app;
ALTER DEFAULT PRIVILEGES FOR ROLE dw_admin GRANT USAGE, SELECT ON SEQUENCES TO dw_app;

-- The migration ledger is the migrator's alone: the app may read it, never rewrite history.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.schema_migrations FROM dw_app;
