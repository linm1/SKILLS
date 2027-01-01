// The harness's own check: a replay takes stored results, so what the body hands T3 again must be the same as the
// first time. Each case here is a body that gives something else, which T3's replay of an open run must never see.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Run } from "./harness.mjs";

const { Effect, Schema, T3 } = globalThis;
const returns = Schema.Struct({ summary: Schema.String });
const part = { name: "part", options: { payload: Schema.Struct({ said: Schema.Number }), returns: Schema.Struct({}) }, body: () => Effect.promise(async () => ({})) };

/** Each body gets a number that is 1 on the first run and 2 on the replay. */
const CHANGED = {
  "an agent's brief": (n) => T3.agent("plan-one", { brief: `brief ${n}`, returns }),
  "the brief of an agent that may fail": (n) => T3.agent.try("plan-one", { brief: `brief ${n}`, returns }),
  "tags that a later call replaces": Effect.fn(function* (n) {
    yield* T3.tags([`first-${n}`]);
    yield* T3.tags(["last"]);
  }),
  "the payload of a part": (n) => T3.invoke("part-1", part, { said: n }),
  "what a step returns, deep inside": (n) =>
    T3.step("one", { returns: Schema.NullOr(Schema.Array(n === 1 ? Schema.String : Schema.Number)) }, Effect.promise(async () => null)),
};

let version = 100;
for (const [what, body] of Object.entries(CHANGED)) {
  const own = ++version;
  let times = 0;
  T3.workflow("plan-build-review", { version: own, returns: Schema.Struct({}) }, () =>
    Effect.gen(function* () {
      yield* body(++times);
      return {};
    }),
  );
  test(`a replay that changes ${what} is caught`, async () => {
    await assert.rejects(new Run({ version: own }).go(), /the replay took other steps/);
  });
}
