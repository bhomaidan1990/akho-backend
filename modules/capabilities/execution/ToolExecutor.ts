import { dispatchTool } from "./ToolDispatcher";

export interface ToolExecutionEvent {
  toolName: string;
  stage: "start" | "result" | "error";
  detail?: string;
}

export async function executeTool<T>(
  toolName: string,
  run: () => Promise<T> | T,
  observe?: (event: ToolExecutionEvent) => void,
): Promise<T> {
  const emit = (event: ToolExecutionEvent) => {
    try {
      const observed = observe?.(event) as unknown;
      if (observed instanceof Promise) observed.catch(() => {});
    } catch {}
  };
  emit({ toolName, stage: "start" });
  try {
    const value = await dispatchTool(run);
    emit({ toolName, stage: "result" });
    return value;
  } catch (error) {
    emit({
      toolName,
      stage: "error",
      detail: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
