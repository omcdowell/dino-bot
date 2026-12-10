// J5 (release shell): a permission prompt reaches the phone (P0) while a long history is loading.
// Needs the P0 lane for permission prompts (sync units) and a seeded long chat. Plan, against the same
// driver: seed a chat with ~1,000 turns, connect cold, open it, and while its history pages load have
// the mock engine raise a permission request on another chat ("mock_plan_approval"); the driver's
// onEvent gets { kind: "permission" } within 1 RTT + 500 ms of the daemon raising it.
export default {
  id: "J5",
  title: "a permission prompt reaches the phone while a long history loads",
  gate: "release",
  profiles: ["bad3g"],
  skip: "shell: needs the driver's permission event and the P0 lane (sync units)",
  async run() {
    throw new Error("J5 is not implemented yet");
  },
};
