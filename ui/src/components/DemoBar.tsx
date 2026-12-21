/** What the demo's bar says, on every page. */
export const DEMO_LABEL = 'Demo: fake models, made-up prices';

/**
 * Across the top of every page in the demo (AppState.demo), above the sidebar and the page alike:
 * its models are fake and its prices made up, so that no screenshot of it passes for real results.
 */
export function DemoBar() {
  return (
    <div className="demo-bar" role="note" title="Every model here is a fake one on this machine, and every price is made up. Nothing is billed.">
      <b>Demo:</b> fake models, made-up prices
    </div>
  );
}
