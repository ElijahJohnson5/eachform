-- Moves the feature storage schema from 0005 to the SDK's default name. The table, its rows and
-- its grants move with the schema.
ALTER SCHEMA "adaptive" RENAME TO "eachform";
