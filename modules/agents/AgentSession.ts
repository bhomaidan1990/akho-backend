export class AgentSession {
  private controllers = new Map<string, AbortController>();

  add(id: string): AbortController {
    const previous = this.controllers.get(id);
    const controller = new AbortController();
    this.controllers.set(id, controller);
    controller.signal.addEventListener("abort", () => {
      if (this.controllers.get(id) === controller) {
        this.controllers.delete(id);
      }
    });
    previous?.abort();
    return controller;
  }

  abort(id: string): void {
    this.controllers.get(id)?.abort();
  }

  delete(id: string): void {
    this.controllers.delete(id);
  }

  get(id: string): AbortController | undefined {
    return this.controllers.get(id);
  }

  get size(): number {
    return this.controllers.size;
  }
}
