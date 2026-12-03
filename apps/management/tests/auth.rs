//! Phase 0 smoke tests: session login and logout through the framework's auth guard.

use app::models::User;
use laravel::model::create;
use laravel::rate_limit::TooManyAttempts;
use laravel::testing::prelude::*;

#[laravel::test]
async fn guests_are_sent_to_the_login_page(app: Application) {
    app.get("/dashboard").await.assert_redirect_to("/login");

    app.get("/login")
        .await
        .assert_ok()
        .assert_inertia()
        .component("auth/Login");
}

#[laravel::test]
async fn users_can_log_in_and_out(app: Application) -> laravel::Result<()> {
    let user = create!(User::factory() { password: "correct horse" }).await?;

    let login = app
        .post("/login")
        .form([("email", user.email.as_str()), ("password", "correct horse")])
        .await;

    login.assert_redirect_to("/dashboard").assert_authenticated_as(&user);

    app.get("/dashboard")
        .with_cookies_from(&login)
        .await
        .assert_ok()
        .assert_inertia()
        .component("Dashboard")
        .equals("name", user.name.as_str());

    let logout = app.post("/logout").with_cookies_from(&login).await;

    logout.assert_redirect_to("/login").assert_guest();

    app.get("/dashboard")
        .with_cookies_from(&logout)
        .await
        .assert_redirect_to("/login");

    Ok(())
}

#[laravel::test]
async fn a_wrong_password_is_rejected(app: Application) -> laravel::Result<()> {
    let user = create!(User::factory() { password: "correct horse" }).await?;

    app.post("/login")
        .from("/login")
        .form([("email", user.email.as_str()), ("password", "battery staple")])
        .await
        .assert_redirect_back_with_errors(&["email"])
        .assert_guest();

    Ok(())
}

/// Wrong-password statuses for `attempts` tries of `email` from `ip`.
async fn guesses(app: &Application, email: &str, ip: [u8; 4], attempts: usize) -> Vec<u16> {
    let mut statuses = Vec::new();
    for attempt in 0..attempts {
        let response = app
            .post("/login")
            .from("/login")
            .with_ip(ip)
            .form([("email", email), ("password", format!("guess-{attempt}").as_str())])
            .await;
        statuses.push(response.status().as_u16());
    }
    statuses
}

/// P3X-3: failed sign-ins are throttled per email and client address, and the answer is the
/// same whether the account exists or not: five wrong passwords, then `429`.
#[laravel::test]
async fn failed_logins_are_throttled_alike_for_known_and_unknown_emails(app: Application) -> laravel::Result<()> {
    let user = create!(User::factory() { password: "correct horse" }).await?;

    let known = guesses(&app, &user.email, [203, 0, 113, 1], 7).await;
    let unknown = guesses(&app, "nobody@example.test", [203, 0, 113, 2], 7).await;
    assert_eq!(known, [302, 302, 302, 302, 302, 429, 429]);
    assert_eq!(unknown, known);

    // Throttled, even the right password is not checked.
    app.post("/login")
        .with_ip([203, 0, 113, 1])
        .form([("email", user.email.as_str()), ("password", "correct horse")])
        .await
        .assert_status(429)
        .assert_error::<TooManyAttempts>()
        .assert_guest();

    // The pair's limit recovers with time; a success clears the email's counters.
    app.travel(2.minutes());
    app.post("/login")
        .with_ip([203, 0, 113, 1])
        .form([("email", user.email.as_str()), ("password", "correct horse")])
        .await
        .assert_redirect_to("/dashboard");
    Ok(())
}

/// P3X-3: guessing one account's password from many addresses runs into the per-email limit
/// (30 an hour), and spraying many accounts from one address into the per-address limit
/// (100 an hour).
#[laravel::test]
async fn distributed_guessing_and_spraying_are_throttled(app: Application) -> laravel::Result<()> {
    let user = create!(User::factory() { password: "correct horse" }).await?;

    let mut statuses = Vec::new();
    for n in 0..35_u8 {
        statuses.extend(guesses(&app, &user.email, [198, 51, 100, n], 1).await);
    }
    assert_eq!(statuses.iter().filter(|s| **s == 302).count(), 30, "{statuses:?}");
    assert_eq!(statuses[30..], [429; 5]);

    let mut statuses = Vec::new();
    for n in 0..105 {
        statuses.extend(guesses(&app, &format!("user{n}@example.test"), [192, 0, 2, 9], 1).await);
    }
    assert_eq!(statuses.iter().filter(|s| **s == 302).count(), 100);
    assert_eq!(statuses[100..], [429; 5]);
    Ok(())
}
