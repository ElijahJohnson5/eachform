//! The Console navigation every organization page shares (`nav`): the organization's applications
//! with their environments and waiting reviews. Handlers call [`share`] after resolving the
//! member, so the navigation shows only the member's own organization.

use laravel::inertia;

use crate::actions::access::Member;
use crate::actions::console_nav;

pub async fn share(member: &Member) -> laravel::Result<()> {
    inertia::share("nav", console_nav::of(member).await?)
}
