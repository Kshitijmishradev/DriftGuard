import type { Octokit } from "@octokit/core";

/**
 * @octokit/app's installation client is a bare @octokit/core instance
 * (no @octokit/plugin-rest-endpoint-methods bundled), so we call the
 * REST API through `.request()` with route strings instead of the
 * usual `.rest.repos.getContent(...)` sugar. Slightly more verbose,
 * one fewer dependency to pin.
 */

export interface FileContent {
  path: string;
  content: string;
  sha: string;
}

/** Fetch a single file's content at a given ref. Returns null if it doesn't exist. */
export async function getFileContent(
  octokit: InstanceType<typeof Octokit>,
  owner: string,
  repo: string,
  path: string,
  ref: string
): Promise<FileContent | null> {
  try {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/contents/{path}", {
      owner,
      repo,
      path,
      ref,
    });

    if (Array.isArray(data) || data.type !== "file" || !("content" in data)) {
      return null; // it's a directory, submodule, or symlink — not a file we can read
    }

    return {
      path,
      content: Buffer.from(data.content, "base64").toString("utf8"),
      sha: data.sha,
    };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
}

/** Recursively lists every blob (file) under the repo tree at a given commit. */
export async function listTreeFiles(
  octokit: InstanceType<typeof Octokit>,
  owner: string,
  repo: string,
  commitSha: string
): Promise<Array<{ path: string; sha: string }>> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/trees/{tree_sha}", {
    owner,
    repo,
    tree_sha: commitSha,
    recursive: "1",
  });

  if (data.truncated) {
    console.warn(
      `[github] tree listing for ${owner}/${repo}@${commitSha} was truncated by GitHub's API ` +
        `(repo has an unusually large number of files) — some doc pages may be missed.`
    );
  }

  return (data.tree ?? [])
    .filter((entry) => entry.type === "blob" && !!entry.path && !!entry.sha)
    .map((entry) => ({ path: entry.path as string, sha: entry.sha as string }));
}

export async function getBlobContent(
  octokit: InstanceType<typeof Octokit>,
  owner: string,
  repo: string,
  fileSha: string
): Promise<string> {
  const { data } = await octokit.request("GET /repos/{owner}/{repo}/git/blobs/{file_sha}", {
    owner,
    repo,
    file_sha: fileSha,
  });
  return Buffer.from(data.content, data.encoding as BufferEncoding).toString("utf8");
}

/** Given a simple glob like "docs/**\/*.{md,mdx}", derive the path prefix and allowed extensions. */
export function parseDocsGlob(glob: string): { prefix: string; extensions: string[] } {
  const prefix = glob.split("*")[0] ?? "";
  const extMatch = glob.match(/\{([^}]+)\}$/);
  const extensions = extMatch
    ? extMatch[1].split(",").map((e) => `.${e.trim()}`)
    : [".md", ".mdx"];
  return { prefix, extensions };
}

function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && "status" in err && (err as { status: unknown }).status === 404;
}
