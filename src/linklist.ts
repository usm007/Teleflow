import * as fs from "fs";

/**
 * Batch lists: one link per line. Blank lines and lines starting with `#`
 * are ignored. A line may be a full message link, or a two-token
 * "<channel> <messageId>" pair (the same two-argument form the CLI takes).
 */

export interface LinkSpec {
  link: string;
  /** Message id, for the "<channel> <id>" two-argument form. */
  extraArg?: string;
}

function parseLine(line: string): LinkSpec | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const parts = trimmed.split(/\s+/);
  if (parts.length === 2 && /^\d+$/.test(parts[1])) {
    return { link: parts[0], extraArg: parts[1] };
  }
  return { link: trimmed };
}

/** Read link specs from a text file. */
export function parseLinkListFile(filePath: string): LinkSpec[] {
  const raw = fs.readFileSync(filePath, "utf8");
  const specs: LinkSpec[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const spec = parseLine(line);
    if (spec) specs.push(spec);
  }
  return specs;
}

/**
 * Build link specs from the CLI's positional arguments. Preserves the
 * existing two-argument form: exactly two positionals with a numeric
 * second one means "<channel> <messageId>". Otherwise every positional
 * is a link of its own.
 */
export function specsFromPositionals(positional: string[]): LinkSpec[] {
  if (positional.length === 2 && /^\d+$/.test(positional[1])) {
    return [{ link: positional[0], extraArg: positional[1] }];
  }
  return positional.map((link) => ({ link }));
}
