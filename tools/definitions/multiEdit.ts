import { multiEditTool as metadata } from "../../internal/tools/definitions/multiEdit";
import type { Tool } from "../..";
import { validateMultiEdit } from "../../internal/edit/searchAndReplace/multiEditValidation";
import { executeMultiFindAndReplace } from "../../internal/edit/searchAndReplace/performReplace";
import { validateSearchAndReplaceFilepath } from "../../internal/edit/searchAndReplace/validateArgs";

export type {
  EditOperation,
  MultiEditArgs,
} from "../../internal/tools/definitions/multiEdit";

export const multiEditTool: Tool = {
  ...metadata,
  preprocessArgs: async (args, extras) => {
    const { edits } = validateMultiEdit(args);
    const fileUri = await validateSearchAndReplaceFilepath(
      args.filepath,
      extras.ide,
    );

    const editingFileContents = await extras.ide.readFile(fileUri);
    const newFileContents = executeMultiFindAndReplace(
      editingFileContents,
      edits,
    );

    return {
      ...args,
      fileUri,
      editingFileContents,
      newFileContents,
    };
  },
};
