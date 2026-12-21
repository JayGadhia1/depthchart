import type { CompareInfo, CompareMode } from '../../../src/shared/types';
import { choiceAside, COMPARE_LABELS } from '../compare';
import { Icon } from './Icon';
import { Menu } from './Menu';

/**
 * What a prompt's answers are compared on, at the right of a tab row: a quiet label and the
 * choice in force, whose menu says what each choice would give ("First line: 12 of 12 same"),
 * worked out from the stored answers. Choosing one sends nothing to any provider.
 */
export function CompareMenu({ info, onChoose }: { info: CompareInfo; onChoose: (mode: CompareMode) => void }) {
  const current = COMPARE_LABELS[info.mode];
  return (
    <>
      <span className="cmp-l" aria-hidden="true">
        Compare
      </span>
      <Menu
        className="cmp"
        label="Compare"
        triggerLabel={`Compare: ${current}`}
        trigger={
          <>
            {current}
            <Icon name="chev" />
          </>
        }
        items={info.choices.map((choice) => ({
          label: COMPARE_LABELS[choice.mode],
          checked: choice.mode === info.mode,
          aside: choiceAside(choice),
          disabled: !choice.available && choice.mode !== info.mode,
          onSelect: () => {
            if (choice.mode !== info.chosen) onChoose(choice.mode);
          },
        }))}
      />
    </>
  );
}
