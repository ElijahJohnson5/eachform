//! Rollback and disable bound to what the person saw (E7-d): with `If-Match: "<artifact>"` the
//! change is refused (412 `installation_moved`) when another artifact is installed by now.

mod support;

use app::models::{DesiredState, Installation};
use laravel::storage;
use laravel::testing::prelude::*;
use support::*;

#[laravel::test]
async fn a_change_bound_to_a_moved_installation_is_refused(app: Application) -> laravel::Result<()> {
    let _disk = storage::fake("s3")?;
    let fx = fixture().await;
    let (contract, _, first) = approved_artifact(&app, &fx, "1.1.0").await;
    let (run, second) = build_artifact(&app, &fx, &contract, "1.2.0").await;
    approve(&app, &fx, run, &second).await;
    install(&app, &fx, "tenant-a", &first).await.assert_ok();
    install(&app, &fx, "tenant-a", &second).await.assert_ok();
    let rollback = fx.installation_url("tenant-a", "/rollback");
    let disable = fx.installation_url("tenant-a", "/disable");

    // The person saw `first` installed, but `second` is by now.
    for url in [&rollback, &disable] {
        app.post(url)
            .token(&fx.publisher_token)
            .header("if-match", format!("\"{first}\""))
            .json(json!({ "reason": "looked at an old summary" }))
            .await
            .assert_status(412)
            .assert_json(json!({
                "code": "installation_moved",
                "details": { "expected": first, "current": second },
            }));
    }
    app.post(&rollback)
        .token(&fx.publisher_token)
        .header("if-match", "not-a-digest")
        .json(json!({ "reason": "bad header" }))
        .await
        .assert_unprocessable();
    let unchanged = Installation::query().first().await?.or_abort(500)?;
    assert_eq!(unchanged.desired_state, DesiredState::Enabled);

    app.post(&rollback)
        .token(&fx.publisher_token)
        .header("if-match", format!("\"{second}\""))
        .json(json!({ "reason": "1.2.0 rejects valid jobs" }))
        .await
        .assert_ok()
        .assert_json(json!({ "artifact": first, "previousArtifact": second }));
    app.post(&disable)
        .token(&fx.publisher_token)
        .header("if-match", first.clone())
        .json(json!({ "reason": "incident" }))
        .await
        .assert_ok()
        .assert_json(json!({ "artifact": first, "state": "disabled" }));
    // Without the header nothing is bound (the earlier API behavior); `*` matches anything.
    app.post(&disable)
        .token(&fx.publisher_token)
        .header("if-match", "*")
        .json(json!({ "reason": "again" }))
        .await
        .assert_ok();

    Ok(())
}
