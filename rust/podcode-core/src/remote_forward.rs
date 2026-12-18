//! The names a paired device's request carries inside podcode-core (ACH-373, R12d). The LAN
//! listener's edge (remote_edge.rs) lets a request through, and the core serves it itself
//! (families/remote_device.rs) as the user, marked with the device its token proved. Nothing is
//! sent on to a TypeScript server any more (ACH-581).

/// The prefix of TypeScript's internal remote app (remoteServer.ts INTERNAL_REMOTE_PREFIX): never
/// served to a caller, on the front door or the LAN listener.
pub const INTERNAL_PREFIX: &str = "/__remote";
/// The device a request is from (remoteServer.ts DEVICE_HEADER).
pub const DEVICE_HEADER: &str = "x-podcode-device";
/// The user's key (userAuth.ts USER_HEADER).
pub const USER_HEADER: &str = "x-podcode-user";
