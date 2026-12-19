import { memo } from 'react';
import { ToolLine } from './Trace';
import { CREATED_DOCUMENTS, createdPlan } from './transcriptView';
import type { Item } from './types';
import { openPlanClicked } from './planButtons';

/** Opens a brief the transcript shows created: its View brief. */
function openBriefClicked(open: () => void) {
  open();
}

export const CreatedPlan = memo(function CreatedPlan({
  item,
  openDocument,
}: {
  item: Item;
  openDocument(document: string): void;
}) {
  const plan = createdPlan(item);
  if (!plan) return <ToolLine item={item} />;
  const kind = CREATED_DOCUMENTS[item.tool?.name ?? ''];
  // Briefs are shown to the user as artifacts.
  const name = kind === 'brief' ? 'artifact' : kind;
  return (
    <section className={`created-plan ${kind}`} aria-label={`Created ${name}`}>
      <span className="created-plan-label">Created {name}</span>
      <strong>{plan.title}</strong>
      {plan.summary && <p>{plan.summary}</p>}
      <div className="created-plan-actions">
        <button
          onClick={() => {
            const open = () =>
              openDocument(kind === 'brief' ? `brief:${plan.id}` : `artifact:${plan.id}`);
            // A plan opens as the plan list's do; a brief has a name of its own.
            if (kind === 'brief') openBriefClicked(open);
            else openPlanClicked(open);
          }}
        >
          View {name}
        </button>
      </div>
    </section>
  );
});
