import type { Tool } from "../..";
import { installSkillTool as sharedInstallSkillTool } from "../../internal/tools/definitions/installSkill";
import { describeSkillInstall } from "../implementations/installSkill";

export const installSkillTool: Tool = {
  ...sharedInstallSkillTool,
  preprocessArgs: describeSkillInstall,
};
