import type { StreamModel } from "./types.ts";

/** Keyless stand-in so the whole app can run locally and in tests. Dev mode only. */
export const streamMock: StreamModel = async function* ({ transcript }) {
  const said = transcript.flatMap((entry) => (entry.role === "user" ? [entry.text] : []));
  for (const word of `[mock reply, turn ${said.length}] You said: ${said.at(-1) ?? ""}`.split(/(?<= )/)) {
    yield word;
  }
};
