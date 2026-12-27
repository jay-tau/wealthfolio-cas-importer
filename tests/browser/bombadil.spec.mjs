import { eventually } from "@antithesishq/bombadil";
import { actions, extract } from "@antithesishq/bombadil/external";

const view = extract((state) => state);
const reading = "Reading the statement…";
const done = () => view.current.review && view.current.questionFocused;

// ponytail: finite milestones let Bombadil stop without an idle action; extend them for a weekly run.
export const busyObserved = eventually(() => view.current.reading === reading);
export const readDisabledWhileBusy = eventually(() => view.current.reading === reading && view.current.readDisabled === true);
export const fileDisabledWhileBusy = eventually(() => view.current.reading === reading && view.current.fileDisabled === true);
export const reachedReview = eventually(() => view.current.review);
export const reachedQuestion = eventually(done);
export const noFakeHostWriteFailures = eventually(() => done() && view.current.writeFailures.length === 0);
export const noErrors = eventually(() => done() && view.current.errors.length === 0 && !view.current.failure);

export const interact = actions(() => {
  const state = view.current;
  if (state.review) return state.question && !state.questionFocused ? ["question"] : [];
  if (state.failure) return [];
  if (state.reading === reading) return state.held ? ["release"] : [];
  if (!state.file) return ["choose"];
  if (!state.password) return ["password"];
  return state.readDisabled === false ? ["read"] : [];
});
