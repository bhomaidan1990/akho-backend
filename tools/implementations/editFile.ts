import { inferResolvedUriFromRelativePath } from "../../internal/util/ideUtils";
import { ToolImpl } from ".";
import { throwIfFileIsSecurityConcern } from "../../indexing/ignore";
import { getCleanUriPath, getUriPathBasename } from "../../internal/util/uri";
import { getStringArg } from "../parseArgs";

async function resolveExisting(args: any, extras: any) {
  const filepath = getStringArg(args, "filepath");
  const uri = await inferResolvedUriFromRelativePath(filepath, extras.ide);
  if (!uri) throw new Error("Failed to resolve path");
  throwIfFileIsSecurityConcern(getCleanUriPath(uri));
  if (!(await extras.ide.fileExists(uri))) {
    throw new Error(`File ${filepath} does not exist. Use create_new_file to create it.`);
  }
  return { filepath, uri, original: await extras.ide.readFile(uri) };
}

async function writeBack(uri: string, content: string, extras: any) {
  await extras.ide.writeFile(uri, content);
  await extras.ide.saveFile(uri);
  void extras.codeBaseIndexer?.refreshCodebaseIndexFiles([uri]);
  return [{ name: getUriPathBasename(uri), description: getCleanUriPath(uri), content: "File edited successfully", uri: { type: "file" as const, value: uri } }];
}

function replaceOnce(content: string, oldString: string, newString: string, replaceAll: boolean) {
  if (!oldString) throw new Error("old_string must not be empty");
  const count = content.split(oldString).length - 1;
  if (count === 0) throw new Error("old_string was not found in the file. Read the file and copy old_string exactly.");
  if (count > 1 && !replaceAll) throw new Error(`old_string occurs ${count} times. Add surrounding lines to make it unique, or set replace_all.`);
  return replaceAll ? content.split(oldString).join(newString) : content.replace(oldString, newString);
}

export const singleFindAndReplaceImpl: ToolImpl = async (args, extras) => {
  const { uri, original } = await resolveExisting(args, extras);
  const next = replaceOnce(original, getStringArg(args, "old_string"), getStringArg(args, "new_string", true), Boolean(args.replace_all));
  return writeBack(uri, next, extras);
};

export const multiEditImpl: ToolImpl = async (args, extras) => {
  const { uri, original } = await resolveExisting(args, extras);
  if (!Array.isArray(args.edits) || !args.edits.length) throw new Error("edits must be a non-empty array");
  let next = original;
  for (const edit of args.edits) next = replaceOnce(next, String(edit.old_string ?? ""), String(edit.new_string ?? ""), Boolean(edit.replace_all));
  return writeBack(uri, next, extras);
};

export const editExistingFileImpl: ToolImpl = async (args, extras) => {
  const { uri } = await resolveExisting(args, extras);
  const changes = getStringArg(args, "changes", true);
  if (/\.\.\.\s*(existing|rest of) code\s*\.\.\./.test(changes)) {
    throw new Error("changes contains an existing-code placeholder, which the backend cannot expand without the apply model. Send the full new file content in changes, or use single_find_and_replace for a targeted edit.");
  }
  return writeBack(uri, changes, extras);
};
