import { call, parseRepository } from "./octokit.js";

/** Runs a request, and answers whether it found something: a 404 is "no", anything else fails. */
export async function found(what, request) {
  try {
    await call(what, request);
    return true;
  } catch (error) {
    if (/failed with 404 /.test(error.message)) {
      return false;
    }
    throw error;
  }
}

export async function findMilestone(octokit, repository, title) {
  const { owner, repo } = parseRepository(repository);
  const milestones = await call(
    `Reading the milestones of ${repository}`,
    octokit.paginate(octokit.rest.issues.listMilestones, {
      owner,
      repo,
      state: "all",
      per_page: 100,
    }),
  );
  const milestone = milestones.find((m) => m.title === title);
  return milestone
    ? { number: milestone.number, state: milestone.state }
    : undefined;
}

export const branchExists = (octokit, repository, branch) =>
  found(
    `Looking for the branch ${branch} of ${repository}`,
    octokit.rest.repos.getBranch({ ...parseRepository(repository), branch }),
  );

export const tagExists = (octokit, repository, tag) =>
  found(
    `Looking for the tag ${tag} of ${repository}`,
    octokit.rest.git.getRef({
      ...parseRepository(repository),
      ref: `tags/${tag}`,
    }),
  );

/**
 * The commit of a branch or commit of a repository, or undefined if it has none. GitHub says
 * 404 for a name it does not know, and 422 for a commit that is not one.
 */
export async function resolveRef(octokit, repository, ref) {
  try {
    const response = await call(
      `Looking for the ref ${ref} of ${repository}`,
      octokit.rest.repos.getCommit({
        ...parseRepository(repository),
        ref,
      }),
    );
    return response.data.sha;
  } catch (error) {
    if (/failed with (404|422) /.test(error.message)) {
      return undefined;
    }
    throw error;
  }
}

/** The milestones of a repository, as GitHub has them (title, description, due_on...). */
export async function listMilestones(octokit, repository) {
  return call(
    `Reading the milestones of ${repository}`,
    octokit.paginate(octokit.rest.issues.listMilestones, {
      ...parseRepository(repository),
      state: "all",
      per_page: 100,
    }),
  );
}

/**
 * The text of a file of a branch of a repository, or undefined if the branch or the file is
 * not there.
 */
export async function readFile(octokit, repository, branch, file) {
  try {
    const { data } = await call(
      `Reading ${file} of ${branch} of ${repository}`,
      octokit.rest.repos.getContent({
        ...parseRepository(repository),
        path: file,
        ref: branch,
      }),
    );
    if (Array.isArray(data) || data.type === "dir") {
      throw new Error(`${file} of ${branch} of ${repository} is not a file`);
    }
    return Buffer.from(data.content ?? "", "base64").toString("utf8");
  } catch (error) {
    if (/failed with 404 /.test(error.message)) {
      return undefined;
    }
    throw error;
  }
}
