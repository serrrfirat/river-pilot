import { useSyncExternalStore } from 'react';
import { workflow } from '../../api';
import { planStage } from '../../PlanList';
import { report } from '../../report';
import type { Artifact, PlanSummary, Thread } from '../../types';
import { isWorking } from '../data/model';
import { Icon } from '../ui/icons';

/*
 * Build, for a plan a thread wrote: the thread that owns it starts on it, as classic's plan
 * view does with its Build button. A thread's plan says "Click Build", so the button sits on the
 * plan's card in the conversation and in the pane it opens in.
 */

/** Plans whose Build was pressed and whose host hasn't answered yet, by id. */
const pressed = new Set<string>();
/** The revision each plan was just built at, until the plan list says so itself. */
const built = new Map<string, number>();
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((listener) => listener());
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Asks the plan's thread to build this revision of it. A refusal goes to that thread. */
export async function buildPlan(plan: Pick<PlanSummary, 'id' | 'threadId' | 'revision'>) {
  if (pressed.has(plan.id)) return;
  pressed.add(plan.id);
  changed();
  try {
    await workflow(plan.threadId, 'build_plan', { id: plan.id, revision: plan.revision });
    built.set(plan.id, plan.revision);
  } catch (error) {
    report(error, plan.threadId);
  } finally {
    pressed.delete(plan.id);
    changed();
  }
}

function usePressed(id: string): boolean {
  return useSyncExternalStore(subscribe, () => pressed.has(id));
}

function useBuilt(id: string): number | undefined {
  return useSyncExternalStore(subscribe, () => built.get(id));
}

/** Where a plan stands for Build: what to say, and whether Build can start now. */
export function buildState(
  plan: Pick<PlanSummary, 'kind' | 'state' | 'builtRevision' | 'buildRequest' | 'revision'>,
  owner: Thread | undefined,
  starting: boolean,
): {
  words: string;
  tone: 'ready' | 'busy' | 'done';
  build?: 'Build' | 'Build again';
  why?: string;
} {
  if (starting) return { words: 'Starting the build', tone: 'busy' };
  const stage = planStage(plan, owner);
  if (stage === 'Done') return { words: 'Done', tone: 'done' };
  if (stage === 'Building') return { words: 'Building', tone: 'busy' };
  const build = stage === 'Approved' ? 'Build again' : 'Build';
  const words = stage === 'Approved' ? 'Built' : 'Ready to build';
  if (!owner) return { words, tone: 'ready', build, why: 'Its thread isn’t here' };
  // Its thread may still be writing the plan: Build waits for the turn to end.
  if (isWorking(owner))
    return { words, tone: 'ready', build, why: 'Once its thread finishes its turn' };
  return { words, tone: stage === 'Approved' ? 'done' : 'ready', build };
}

/**
 * A plan's stage and its Build button. `bar` is the strip along a plan's card; without it,
 * the button alone, for a pane's header.
 */
export function PlanBuild({
  plan,
  owner,
  bar = false,
}: {
  plan: PlanSummary | Artifact;
  owner: Thread | undefined;
  bar?: boolean;
}) {
  const starting = usePressed(plan.id);
  const justBuilt = useBuilt(plan.id);
  if (plan.kind !== 'plan') return null;
  // Built here a moment ago, before the plan list caught up.
  const seen =
    justBuilt !== undefined && (plan.builtRevision ?? 0) < justBuilt
      ? { ...plan, builtRevision: justBuilt }
      : plan;
  const state = buildState(seen, owner, starting);
  const button = state.build && (
    <button
      className={`btn sm ${state.build === 'Build' ? 'pri' : 'ring'} pb-go`}
      type="button"
      disabled={!!state.why}
      title={state.why ?? `Start ${owner ? 'its thread' : 'the thread'} on this plan`}
      onClick={() => void buildPlan(plan)}
    >
      <Icon name="play" size={13} />
      {state.build}
    </button>
  );
  if (!bar)
    return (
      button ?? (
        <span className={`pb-stage is-${state.tone}`} role="status">
          {state.tone === 'busy' && <span className="spin sm" aria-hidden="true" />}
          {state.words}
        </span>
      )
    );
  return (
    <div className="pb">
      <span className={`pb-stage is-${state.tone}`} role="status">
        {state.tone === 'busy' ? (
          <span className="spin sm" aria-hidden="true" />
        ) : (
          <Icon name={state.tone === 'done' ? 'check' : 'list'} size={13} />
        )}
        {state.words}
        {state.why && <small>· {state.why.toLowerCase()}</small>}
      </span>
      {button}
    </div>
  );
}

/** Forgets Builds pressed and made, for tests. */
export function resetPlanBuildsForTest() {
  pressed.clear();
  built.clear();
  changed();
}
