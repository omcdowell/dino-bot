// J1 (release shell): fresh install from the release manifest -> setup questions while the core pack
// downloads -> pair by QR -> first reply. Needs the pack manifest from R3/R5 (installer units); until
// then the runner reports it as skipped. Plan, against the same driver:
//   1. lab server container starts empty; install.sh runs with DINOBOT_MANIFEST pointing at a local
//      manifest server on the lab network (shaped by the profile), answers from an answers file;
//   2. measure time-to-QR and that pairing never waits for packs;
//   3. the driver pairs from the QR payload (connect with the offered key), createChat, compose,
//      first token within the J2 budget.
export default {
  id: "J1",
  title: "fresh install -> questions during download -> pair by QR -> first reply",
  gate: "release",
  profiles: ["lan", "bad3g"],
  skip: "shell: needs the core/pack release manifest from R3/R5",
  async run() {
    throw new Error("J1 is not implemented yet");
  },
};
