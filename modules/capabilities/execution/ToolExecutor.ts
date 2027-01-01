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
  observe?.({ toolName, stage: "start" });
  try {
    const value = await dispatchTool(run);
    observe?.({ toolName, stage: "result" });
    return value;
  } catch (error) {
    observe?.({
      toolName,
      stage: "error",
      detail: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}
