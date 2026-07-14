import { useEffect, useRef } from "react";
import {
  subscribeUserActions,
  type UserActionFact,
} from "./userActionContract";

export function useUserActionSubscription(
  listener: (fact: UserActionFact) => void,
): void {
  const listenerRef = useRef(listener);
  listenerRef.current = listener;

  useEffect(
    () => subscribeUserActions((fact) => listenerRef.current(fact)),
    [],
  );
}
