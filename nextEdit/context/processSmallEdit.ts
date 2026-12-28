import { IDE, Position } from "../..";
import { ConfigHandler } from "../../config/ConfigHandler";
import { isSecurityConcern } from "../../indexing/ignore.js";
import { NextEditProvider } from "../NextEditProvider";
import { EditAggregator } from "./aggregateEdits";
import { BeforeAfterDiff, createDiff, DiffFormatType } from "./diffFormatting";
import { processNextEditData } from "./processNextEditData";

export const processSmallEdit = async (
  beforeAfterdiff: BeforeAfterDiff,
  cursorPosBeforeEdit: Position,
  cursorPosAfterPrevEdit: Position,
  configHandler: ConfigHandler,
  ide: IDE,
) => {
  // Get the current context data from the most recent message
  const currentData = (EditAggregator.getInstance() as any)
    .latestContextData || {
    configHandler: configHandler,
    recentlyEditedRanges: [],
    recentlyVisitedRanges: [],
  };

  if (!isSecurityConcern(beforeAfterdiff.filePath)) {
    NextEditProvider.getInstance().addDiffToContext(
      createDiff({
        beforeContent: beforeAfterdiff.beforeContent,
        afterContent: beforeAfterdiff.afterContent,
        filePath: beforeAfterdiff.filePath,
        diffType: DiffFormatType.Unified,
        contextLines: 3, // NOTE: This can change depending on experiments!
        workspaceDir: currentData.workspaceDir,
      }),
    );
  }

  void processNextEditData({
    filePath: beforeAfterdiff.filePath,
    beforeContent: beforeAfterdiff.beforeContent,
    afterContent: beforeAfterdiff.afterContent,
    cursorPosBeforeEdit: cursorPosBeforeEdit,
    cursorPosAfterPrevEdit: cursorPosAfterPrevEdit,
    ide: ide,
    configHandler: currentData.configHandler,
    recentlyEditedRanges: currentData.recentlyEditedRanges,
    recentlyVisitedRanges: currentData.recentlyVisitedRanges,
    workspaceDir: currentData.workspaceDir,
  });
};
