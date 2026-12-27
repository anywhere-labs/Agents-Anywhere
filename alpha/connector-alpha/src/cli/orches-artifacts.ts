/** CLI adapter for the cloud-only group artifact tools. */
import { asRecord, lastVal, OrchesUsageError, parseIntFlag, resolveIdempotencyKeyFlags, type ParsedOrchesArgs } from "./orches-args.js";

const kinds = ["drive_file", "github_pr", "github_issue", "git_branch", "link"];

export function artifactArgs(parsed: ParsedOrchesArgs, push: boolean) {
  const value = (name: string) => lastVal(parsed, name)?.trim();
  const kind = value("kind");
  if ((push || kind !== undefined) && !kinds.includes(kind ?? "")) {
    throw new OrchesUsageError(`Expected --kind ${kinds.join("|")}`);
  }
  const args: Record<string, unknown> = {};
  if (kind) args.kind = kind;
  if (!push) {
    if (value("cursor")) args.cursor = value("cursor");
    const limit = parseIntFlag(value("limit"), "--limit", 1, 100);
    if (limit !== undefined) args.limit = limit;
    return args;
  }

  for (const name of ["title", "summary", "url", "repo", "state", "branch", "commit-sha", "drive-file"]) {
    const raw = value(name);
    if (raw !== undefined) args[name === "drive-file" ? "drive_file_id" : name.replace("-", "_")] = raw;
  }
  let url: URL | undefined;
  if (typeof args.url === "string") {
    if (!/^https?:\/\//iu.test(args.url) || /[\s\\]/u.test(args.url) || !URL.canParse(args.url)) {
      throw new OrchesUsageError("Use an absolute http:// or https:// URL");
    }
    url = new URL(args.url);
    if (url.username || url.password) throw new OrchesUsageError("Remove credentials from --url");
  }
  const number = parseIntFlag(value("number"), "--number", 1, 2147483647);
  if (number !== undefined) args.number = number;
  if (kind === "github_pr" || kind === "github_issue") {
    if (url) {
      const match = /^\/([^/]+\/[^/]+)\/(pull|issues)\/([1-9][0-9]*)\/?$/u.exec(url.pathname);
      if (!match || match[2] !== (kind === "github_pr" ? "pull" : "issues") ||
          (args.repo && value("repo")?.toLowerCase() !== match[1]!.toLowerCase()) ||
          (number !== undefined && number !== Number(match[3]))) {
        throw new OrchesUsageError("GitHub URL must match --kind, --repo and --number");
      }
      args.repo = match[1];
      args.number = parseIntFlag(match[3], "--number", 1, 2147483647);
    }
    if (!args.repo || !args.number) throw new OrchesUsageError("Provide --url or both --repo and --number");
  } else if (kind === "drive_file" && !args.drive_file_id) {
    throw new OrchesUsageError("Provide --drive-file with an uploaded Drive file ID");
  } else if (kind === "git_branch" && (!args.repo || !args.branch)) {
    throw new OrchesUsageError("Provide --repo and --branch");
  } else if (kind === "link" && !url) {
    throw new OrchesUsageError("Provide --url");
  }
  args.client_artifact_id = resolveIdempotencyKeyFlags(parsed, "art_", "client-artifact-id");
  if (parsed.booleans.has("no-message")) args.post_message = false;
  return args;
}

export function describeArtifact(raw: unknown): string {
  const a = asRecord(raw);
  const fields = [a.kind, a.title, a.producer_display_name, a.state, a.repo, a.branch, a.commit_sha,
    a.filename, a.size_bytes != null ? `${a.size_bytes} B` : null, a.archived_at ? "archived" : a.url, a.artifact_id];
  return [...new Set(fields.filter(Boolean))].join(" · ");
}
