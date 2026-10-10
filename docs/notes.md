# YapBay API Notes

Open work is tracked in Linear (Panmoni, project "Harden the YapBay API").

## Ref

### Deploy

- podman stop yapbay-api-server
- podman rm yapbay-api-server
- npm run deploy

### Clean DB Reset

DROP DATABASE IF EXISTS yapbay;
CREATE DATABASE yapbay;
GRANT ALL PRIVILEGES ON DATABASE yapbay TO yapbay;

-- Set schema permissions
\c yapbay
GRANT USAGE, CREATE ON SCHEMA public TO yapbay;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO yapbay;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO yapbay;
\q

psql postgres://yapbay:PASSWD@localhost:5432/yapbay -f schema.sql

Get id from mathesar
SELECT \* FROM public.mathesar_database;

Delete
DELETE FROM public.mathesar_userdatabaserolemap WHERE database_id = 9;
DELETE FROM public.mathesar_database WHERE name = 'yapbay';

re-add to mathesar

#### check

-- Check all tables exist
\dt

-- Verify networks were inserted
SELECT name, chain_id, is_active FROM networks;

-- Check total table count (should be 13 tables)
SELECT count(\*) FROM information_schema.tables WHERE table_schema = 'public';

-- Check indexes were created
SELECT count(\*) FROM pg_indexes WHERE schemaname = 'public';

### Migrations

./scripts/migrate.js


### Helius RPC
https://dashboard.helius.dev/usage?projectId=13770995-96e0-4ee3-ad4b-4f8d61166fb8