import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { focusDropped, nextOpen, type QuestionStop } from "../../lib/focus";

/**
 * The Review screen's one status region and its focus moves. `announce` says what changed, read out
 * afresh even when it's the same text. `announceWhile` returns a function that clears its own
 * announcement if it's still the latest. `focusSoon` moves the focus once the element is on screen:
 * always for `force`, else only when the control pressed went away (`focusDropped`) or still holds
 * the focus while its request completes. An element with `data-focus-first` passes the focus to its
 * first radio, button or input.
 */
export function useReviewFocus() {
  const [said, setSaid] = useState("");
  const sayTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const announce = (text: string) => {
    setSaid("");
    clearTimeout(sayTimer.current);
    sayTimer.current = setTimeout(() => setSaid(text), 60);
  };
  const announceWhile = (text: string) => {
    announce(text);
    const timer = sayTimer.current;
    return () => {
      if (sayTimer.current !== timer) return false;
      clearTimeout(timer);
      sayTimer.current = undefined;
      setSaid("");
      return true;
    };
  };
  useEffect(() => () => clearTimeout(sayTimer.current), []);

  const pendingFocus = useRef<{ id: string; force: boolean; origin?: Element | null; until: number } | null>(null);
  // A render runs the effect below even when nothing else changes, as for Go to the question.
  const [, focusRender] = useState(0);
  const focusSoon = (target: string, force = false, origin?: Element | null) => {
    pendingFocus.current = { id: target, force, origin, until: Date.now() + 5000 };
    focusRender((n) => n + 1);
  };
  useLayoutEffect(() => {
    const pending = pendingFocus.current;
    if (!pending) return;
    if (Date.now() > pending.until) {
      pendingFocus.current = null;
      return;
    }
    const element = document.getElementById(pending.id);
    if (!element) return;
    pendingFocus.current = null;
    if (!pending.force && !focusDropped() && !(document.hasFocus() && pending.origin === document.activeElement)) return;
    const first = element.dataset.focusFirst ? element.querySelector<HTMLElement>("[role=radio], button, input") : null;
    (first ?? element).focus();
    (first ?? element).scrollIntoView?.({ block: "nearest" });
  });
  return { said, announce, announceWhile, focusSoon };
}

/** Hold lost focus on the footer while an answer changes the plan, then follow question order. */
export function useAnswerFocus(
  ready: boolean,
  ids: { summary: string; questions: string },
  questionOrder: () => QuestionStop[],
  lookingUp: boolean,
  focusSoon: ReturnType<typeof useReviewFocus>["focusSoon"],
  announceDone: () => void,
) {
  const pending = useRef<{ from: string; summary?: HTMLElement | null } | null>(null);
  useLayoutEffect(() => {
    const answer = pending.current;
    if (!answer || ready || answer.summary !== undefined) return;
    answer.summary = focusDropped() ? document.getElementById(ids.summary) : null;
    answer.summary?.focus();
  });
  useEffect(() => {
    const answer = pending.current;
    if (!ready || !answer) return;
    pending.current = null;
    const order = questionOrder();
    // Changed evidence can reopen the question just answered.
    const next = nextOpen(order, answer.from) ?? order.find((q) => q.open);
    const { summary } = answer;
    if (summary === undefined || (summary && document.hasFocus() && document.activeElement === summary)) {
      if (next) next.go(false, summary);
      else if (lookingUp) focusSoon(ids.questions, false, summary);
      else if (!summary) focusSoon(ids.summary);
    }
    if (!next && !lookingUp) announceDone();
  });
  return (from: string | null) => {
    pending.current = from ? { from } : null;
  };
}
