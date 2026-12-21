import { expectTypeOf, it } from 'vitest';
import type { Estimate as ServerEstimate } from '../src/replay/engine.js';
import type { Keys } from '../src/replay/keys.js';
import type { Answer as ServerAnswer, RunFile as ServerRunFile, Target as ServerTarget } from '../src/replay/types.js';
import type { CompareMode as ServerCompareMode, Flag as ServerFlag } from '../src/replay/change.js';
import type { PricedModel as ServerPricedModel } from '../src/replay/prices.js';
import type { RunView as ServerRunView } from '../src/replay/view.js';
import type { Board } from '../src/server/board.js';
import type { Answer, BoardRow, BoardString, CompareInfo, CompareMode, Estimate, Flag, KeySources, PricedModel, RunFile, RunView, Target } from '../src/shared/types.js';

// The UI cannot import src/replay (it reads files), so src/shared/types.ts repeats the
// shapes the API sends. `pnpm typecheck` fails here as soon as the two drift apart.
it('the shared replay types are the ones the server sends', () => {
  expectTypeOf<Target>().toEqualTypeOf<ServerTarget>();
  expectTypeOf<Answer>().toEqualTypeOf<ServerAnswer>();
  expectTypeOf<Flag>().toEqualTypeOf<ServerFlag>();
  expectTypeOf<RunFile>().toEqualTypeOf<ServerRunFile>();
  expectTypeOf<Estimate>().toEqualTypeOf<ServerEstimate>();
  expectTypeOf<RunView>().toEqualTypeOf<ServerRunView>();
  expectTypeOf<KeySources>().toEqualTypeOf<ReturnType<Keys['status']>>();
  expectTypeOf<CompareMode>().toEqualTypeOf<ServerCompareMode>();
  expectTypeOf<PricedModel>().toEqualTypeOf<ServerPricedModel>();
  expectTypeOf<CompareInfo>().toEqualTypeOf<NonNullable<Awaited<ReturnType<Board['compare']>>>>();
});

it('the board is what GET /api/board sends, counted as the run view counts', () => {
  expectTypeOf<Awaited<ReturnType<Board['rows']>>>().toEqualTypeOf<BoardRow[]>();
  type Counts = 'same' | 'differs' | 'flagged' | 'failed' | 'notMeasured';
  expectTypeOf<Pick<BoardString, Counts>>().toEqualTypeOf<Pick<RunView['targets'][number], Counts>>();
  expectTypeOf<BoardString['costEstimated']>().toEqualTypeOf<RunView['targets'][number]['estimated']>();
});
