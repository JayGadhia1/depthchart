// The fake provider as the tests run it: with the behaviours only tests ask for by a model's name
// (a model named fake-hang never answers, fake-leak-key quotes the key back, …), which the copy
// depthchart demo ships never has. Everything else is src/demo/fake.ts as it is.
import { startFakeProvider as startShippedFake, type FakeProvider, type FakeProviderOptions } from '../src/demo/fake.js';

export * from '../src/demo/fake.js';

/** The fake provider, with its test-only behaviours on. */
export function startFakeProvider(opts: FakeProviderOptions = {}): Promise<FakeProvider> {
  return startShippedFake({ testSwitches: true, ...opts });
}
