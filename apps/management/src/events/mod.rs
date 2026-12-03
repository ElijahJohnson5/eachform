use laravel::event::Event;

#[derive(Debug, Event)]
pub struct ExampleEvent {
    pub id: u64,
}
