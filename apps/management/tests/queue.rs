//! Phase 0 smoke tests: the `database` queue driver, retries and permanent failure, run by a real
//! `queue:work` inside the test application.

use app::models::{BuildRun, BuildStatus};
use laravel::model::update;
use laravel::queue::{Attempt, Queueable, job};
use laravel::testing::prelude::*;

/// Stands in for the build-worker dispatch: fails its first `failures` attempts.
#[derive(Queueable)]
struct FlakyBuild {
    build_run: BuildRun,
    failures: u32,
}

#[job(name = "smoke.flaky_build", tries = 3)]
impl FlakyBuild {
    async fn handle(self, attempt: &Attempt) -> laravel::Result<()> {
        let mut run = self.build_run;
        let attempts = i64::from(attempt.number());

        update!(run {
            status: BuildStatus::Running,
            attempts
        })
        .await?;

        if attempt.number() <= self.failures {
            return Err(laravel::Error::msg("build worker unavailable"));
        }

        update!(run {
            status: BuildStatus::Succeeded
        })
        .await?;

        Ok(())
    }

    async fn failed(self, error: &laravel::Error) -> laravel::Result<()> {
        let mut run = self.build_run;

        update!(run {
            status: BuildStatus::Failed,
            error: Some(error.to_string())
        })
        .await?;

        Ok(())
    }
}

fn database_queue() -> Application {
    app::testing::configure()
        .with_env("QUEUE_CONNECTION", "database")
        .create()
}

#[laravel::test(app = database_queue)]
async fn dispatch_stores_the_job_in_the_jobs_table(app: Application) -> laravel::Result<()> {
    let run = BuildRun::factory().create().await?;

    FlakyBuild {
        build_run: run,
        failures: 0,
    }
    .dispatch()
    .await?;

    app.assert_database_count("jobs", 1).await;
    app.assert_database_has("jobs", json!({ "queue": "default", "attempts": 0 }))
        .await;

    Ok(())
}

#[laravel::test(app = database_queue)]
async fn a_failed_attempt_is_retried_until_it_succeeds(app: Application) -> laravel::Result<()> {
    let run = BuildRun::factory().create().await?;
    let id = run.id;

    FlakyBuild {
        build_run: run,
        failures: 1,
    }
    .dispatch()
    .await?;

    app.command("queue:work --stop-when-empty").await.assert_successful();

    let run = BuildRun::find_or_fail(id).await?;
    assert_eq!(run.status, BuildStatus::Succeeded);
    assert_eq!(run.attempts, 2);

    app.assert_database_empty("jobs").await;
    app.assert_database_empty("failed_jobs").await;

    Ok(())
}

#[laravel::test(app = database_queue)]
async fn a_job_that_keeps_failing_lands_in_failed_jobs(app: Application) -> laravel::Result<()> {
    let run = BuildRun::factory().create().await?;
    let id = run.id;

    FlakyBuild {
        build_run: run,
        failures: u32::MAX,
    }
    .dispatch()
    .await?;

    app.command("queue:work --stop-when-empty").await.assert_successful();

    let run = BuildRun::find_or_fail(id).await?;
    assert_eq!(run.status, BuildStatus::Failed);
    assert_eq!(run.attempts, 3);
    assert!(
        run.error
            .is_some_and(|error| error.contains("build worker unavailable"))
    );

    app.assert_database_empty("jobs").await;
    app.assert_database_count("failed_jobs", 1).await;
    app.assert_database_has("failed_jobs", json!({ "connection": "database", "queue": "default" }))
        .await;

    Ok(())
}
