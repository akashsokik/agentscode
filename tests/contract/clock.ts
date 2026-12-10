// ACH-441: a contract server's clock pinned to a time of day. The default settings keep quiet hours
// (22:00 to 08:00) and the recorded homes 22:00 to 07:00; both hold the turns PodCode starts on its
// own (claim prompts, lapse warnings, resume notices), so a test that waits for one passes only by day
// unless its servers' clocks start at a fixed hour. PODCODE_CONTRACT_CLOCK_MS is read by
// server/contract.ts, the in-process target and podcode-core (wakeups.rs).

/** StartOptions.env that starts every server's clock at the next local noon, the same for a whole file. */
export function atLocalNoon(now = new Date()): { PODCODE_CONTRACT_CLOCK_MS: string } {
  const noon = new Date(now);
  noon.setHours(12, 0, 0, 0);
  if (noon.getTime() < now.getTime()) noon.setDate(noon.getDate() + 1);
  return { PODCODE_CONTRACT_CLOCK_MS: String(noon.getTime() - now.getTime()) };
}
