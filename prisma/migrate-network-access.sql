-- Puede ejecutarse desde pgAdmin o psql. Es seguro volver a ejecutarlo si ya se aplicó.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE t.typname = 'NetworkAccess'
      AND n.nspname = current_schema()
  ) THEN
    CREATE TYPE "NetworkAccess" AS ENUM ('PUBLIC', 'INTERNAL');
  END IF;
END
$$;

ALTER TABLE "User"
ADD COLUMN IF NOT EXISTS "network_access" "NetworkAccess" NOT NULL DEFAULT 'PUBLIC';
