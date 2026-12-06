# @bge/live

The contract of the live namespace (#1533): a WebSocket namespace where a client subscribes to live topics, strings such as `event:<id>:chat`. A live topic type, a provider marked with `@RegisterLiveTopicType()`, parses the live topics it owns and checks access as the subscriber (`authorize`), never with the authority of whoever caused the change being published. The lib holds only the contract: the types, frame names, caps, room names, refusals and the `LivePublisher` token. The gateway and the registry live in the api.

Every refusal is a coded error (`LIVE_TOPIC_NOT_FOUND`, `LIVE_TOPIC_INVALID`, `LIVE_TOPIC_LIMIT_REACHED`) with a localizable message. Why realtime goes through live topics checked as the subscriber is recorded in [ADR 0007](../../../docs/adr/0007-realtime-goes-through-live-topics-checked-as-the-subscriber.md).
