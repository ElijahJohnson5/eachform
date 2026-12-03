use laravel::db::{self, AnyTransaction};

pub async fn migrate(tx: &mut AnyTransaction<'_>) -> laravel::Result<()> {
    tx.schema()
        .create("environments", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("application_id").constrained().no_action_on_delete();
            table.string("name").length(63);
            table.big_integer("lease_seconds").default(86_400);
            // Test environments may use leases shorter than the production minimum...
            table.boolean("is_test").default(false);
            table.big_integer("last_generation").default(0);
            table.timestamps();

            table.unique(["application_id", "name"]);
        })
        .await?;

    tx.schema()
        .create("blobs", |table| {
            table.string("digest").length(71).primary();
            table.big_integer("size");
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("contract_snapshots", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.string("digest").length(71);
            table.integer("protocol_version");
            table.jsonb("bundle");
            table.foreign_id("registered_by").nullable().references("users").null_on_delete();
            table.timestamps();

            table.unique(["environment_id", "digest"]);
        })
        .await?;

    tx.schema()
        .alter("environments", |table| {
            table
                .foreign_uuid("active_contract_id")
                .nullable()
                .references("contract_snapshots")
                .no_action_on_delete();
        })
        .await?;

    tx.schema()
        .create("credentials", |table| {
            table.uuid("id").primary();
            table.string("kind").length(32);
            table.foreign_uuid("organization_id").nullable().references("organizations").no_action_on_delete();
            table.foreign_id("user_id").nullable().references("users").cascade_on_delete();
            table.foreign_uuid("environment_id").nullable().references("environments").no_action_on_delete();
            table.string("name");
            table.char("token_hash").length(64).unique();
            table.string("prefix").length(16);
            table.jsonb("scopes");
            table.timestamp("expires_at").nullable();
            table.timestamp("revoked_at").nullable();
            table.timestamp("last_used_at").nullable();
            table.foreign_id("created_by").nullable().references("users").null_on_delete();
            table.timestamps();
        })
        .await?;

    tx.schema()
        .create("features", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("application_id").constrained().no_action_on_delete();
            table.string("slug").length(64);
            table.timestamps();

            table.unique(["application_id", "slug"]);
        })
        .await?;

    tx.schema()
        .create("feature_drafts", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("feature_id").constrained().no_action_on_delete();
            table.big_integer("revision");
            table.string("source_digest").length(71);
            table.integer("file_count");
            table.big_integer("source_size");
            table.foreign_id("author_id").nullable().references("users").null_on_delete();
            table.timestamps();

            table.unique(["feature_id", "revision"]);
            table.unique(["feature_id", "source_digest"]);
        })
        .await?;

    tx.schema()
        .create("external_tenants", |table| {
            table.uuid("id").primary();
            table.foreign_uuid("environment_id").constrained().no_action_on_delete();
            table.string("external_id").length(128);
            table.string("name").nullable();
            table.timestamps();

            table.unique(["environment_id", "external_id"]);
        })
        .await?;

    // Each credential kind carries exactly the scope ids it needs...
    db::query!(
        tx,
        "ALTER TABLE credentials ADD CONSTRAINT credentials_kind_scope_check CHECK (
            (kind = 'user_token' AND user_id IS NOT NULL AND organization_id IS NOT NULL AND environment_id IS NULL)
            OR (kind = 'runtime' AND user_id IS NULL AND organization_id IS NOT NULL AND environment_id IS NOT NULL)
            OR (kind = 'build_worker' AND user_id IS NULL AND organization_id IS NULL AND environment_id IS NULL)
        )"
    )
    .statement()
    .await?;

    db::query!(
        tx,
        "ALTER TABLE environments ADD CONSTRAINT environments_lease_seconds_check
            CHECK (lease_seconds BETWEEN 60 AND 2592000 AND (is_test OR lease_seconds >= 3600))"
    )
    .statement()
    .await?;

    Ok(())
}
