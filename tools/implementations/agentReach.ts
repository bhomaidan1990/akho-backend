import type { ToolExtras } from "../..";
import {
  AgentReachFailure,
  executeAgentReachResearch,
} from "../../context/agentReach/cli";
import type { ToolImpl } from "./index";

export const agentReachResearchImpl: ToolImpl = async (
  args,
  extras: ToolExtras,
) => {
  try {
    return await executeAgentReachResearch(args, {
      config: extras.config,
      abortSignal: extras.abortSignal,
    });
  } catch (error) {
    if (!(error instanceof AgentReachFailure)) throw error;
    return [
      {
        name: "Agent-Reach research stopped",
        description: "The requested external research action did not run or did not complete.",
        content: [
          "Status: " + error.code,
          "Reason: " + error.message,
          error.hint ? "Required next step: " + error.hint : "",
          "Do not switch backends, retry in a loop, bypass a platform block, or perform login/management actions through this tool.",
        ]
          .filter(Boolean)
          .join("\n"),
      },
    ];
  }
};
