// Workspace lints apply here, minus two that fire on framework conventions rather than on our code:
// `#[command]` expansions use fully qualified paths, and `laravel::db::migrations!` embeds each
// `pub async fn migrate` from database/migrations in a private module (as `make:migration` writes it)...
#![allow(unused_qualifications, unreachable_pub)]

pub mod actions;
mod app;
pub mod config;
mod console;
pub mod eachform;
pub mod events;
pub mod http;
pub mod jobs;
pub mod listeners;
pub mod models;
pub mod routes;
#[path = "../database/seeders/mod.rs"]
pub mod seeders;
pub mod services;
pub mod support;
pub mod testing;
pub mod tls;

pub use app::{configure, create};
