/** Correlate native interactions with live group watches. No action or input leaves the hub. */
export type InteractionAttempt = (id: string, confirmed: Promise<boolean>) => void;

export class ChatInteractions {
  private readonly listeners = new Map<string, Set<InteractionAttempt>>();

  forSession(sessionId: string) {
    return (listener: InteractionAttempt) => {
      const set = this.listeners.get(sessionId) ?? new Set<InteractionAttempt>();
      this.listeners.set(sessionId, set);
      set.add(listener);
      return () => {
        set.delete(listener);
        if (!set.size) this.listeners.delete(sessionId);
      };
    };
  }

  interact(sessionId: string, id: string, invoke: () => Promise<{ resolved: boolean }>) {
    const listeners = this.listeners.get(sessionId);
    if (!listeners?.size) return invoke();
    // Register before calling AAP: an adapter can remove the card synchronously.
    const result = Promise.resolve().then(invoke);
    const confirmed = result.then(
      (r) => r.resolved === true,
      () => false,
    );
    for (const listener of listeners) listener(id, confirmed);
    return result;
  }
}
