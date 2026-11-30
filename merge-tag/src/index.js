import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "@actions/core";
import { authenticate, git, gitTry, requireIdentity } from "./git.js";
import { TitledError, execute, isMain } from "./run.js";
import { addSummary, table } from "./summary.js";

export const DEFAULT_PLAN_FILE = "post-publish/plan.json";
export const DEFAULT_MERGE_FILE = "post-publish/merge.json";

// The branches of the OSS repository are worked on in this namespace, and the ones of the
// commercial repository in the other: no OSS branch is ever the commercial branch of the same
// name (main is a branch of both). The tag is in a ref of its own.
export const OSS_NAMESPACE = "refs/post-publish/oss";
export const COMMERCIAL_NAMESPACE = "refs/post-publish/commercial";
// Each tag of a train is in a ref of its own, in this namespace.
export const TAGS_NAMESPACE = "refs/post-publish/tags";
export const tagRefOf = (tag) => `${TAGS_NAMESPACE}/${tag}`;
const ossRef = (branch) => `${OSS_NAMESPACE}/${branch}`;
const commercialRef = (branch) => `${COMMERCIAL_NAMESPACE}/${branch}`;

const PROPERTIES = "gradle.properties";
const CATALOG = "gradle/libs.versions.toml";

/** What git printed for a command, exactly (no newline is taken off), or undefined if it failed. */
function gitRaw(directory, ...args) {
  try {
    return execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
}

/** The entries `name = "value"` of the [versions] section of a version catalog. */
export function catalogVersions(text) {
  const versions = {};
  let inVersions = false;
  for (const line of (text ?? "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[")) {
      inVersions = trimmed === "[versions]";
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+)\s*=\s*"([^"]*)"/.exec(trimmed);
    if (inVersions && match) {
      versions[match[1]] = match[2];
    }
  }
  return versions;
}

/**
 * A merge does the work of a normal merge, and settles the two files that carry versions:
 *
 * - gradle.properties is restored from one side, whether it conflicts or not: a merge never
 *   decides the version of a branch.
 * - the version catalog is merged, and where both sides changed the same lines, one side is
 *   preferred, as the lines of that side are the ones to keep.
 *
 * Any other conflict fails the run, with the merge undone: it is for a person to merge.
 */
class Merger {
  constructor(directory) {
    this.directory = directory;
    this.created = { oss: [], commercial: [] };
    this.merges = [];
  }

  git(...args) {
    return git(this.directory, ...args);
  }

  checkout(ref) {
    this.git("checkout", "--quiet", "--detach", ref);
  }

  head() {
    return this.git("rev-parse", "HEAD");
  }

  /** Records the work on a branch: the ref of its namespace is where HEAD is. */
  save(ref) {
    this.git("update-ref", ref, "HEAD");
  }

  /** Whether the commit is in the history of HEAD already. */
  contains(source) {
    return (
      gitTry(this.directory, "merge-base", "--is-ancestor", source, "HEAD")
        .code === 0
    );
  }

  /**
   * Resolves the conflicts of the version catalog in favour of one side (`ours` is the branch
   * that is checked out, `theirs` what is merged into it), and leaves the other hunks as they
   * were merged. It does nothing if the catalog has no conflict, or if one side deleted it.
   */
  resolveCatalog(side) {
    const unmerged = this.git("diff", "--name-only", "--diff-filter=U")
      .split("\n")
      .filter(Boolean);
    if (!unmerged.includes(CATALOG)) {
      return;
    }
    const base = gitRaw(this.directory, "show", `:1:${CATALOG}`) ?? "";
    const ours = gitRaw(this.directory, "show", `:2:${CATALOG}`);
    const theirs = gitRaw(this.directory, "show", `:3:${CATALOG}`);
    if (ours === undefined || theirs === undefined) {
      return;
    }
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "catalog-"));
    try {
      fs.writeFileSync(path.join(work, "ours"), ours);
      fs.writeFileSync(path.join(work, "base"), base);
      fs.writeFileSync(path.join(work, "theirs"), theirs);
      const merged = gitTry(
        work,
        "merge-file",
        "-p",
        `--${side}`,
        "ours",
        "base",
        "theirs",
      );
      if (merged.code !== 0) {
        return;
      }
      // the output of gitTry has its last newline taken off
      fs.writeFileSync(
        path.join(this.directory, CATALOG),
        `${merged.stdout}\n`,
      );
      this.git("add", "--", CATALOG);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  /**
   * Merges a branch (or the tag) into the one that is checked out. `properties` and `catalog`
   * say which side wins: `target` (the branch that is checked out) or `source`. If the source
   * is in the history already, nothing is merged. It is a merge commit even if it could be
   * fast forwarded to. It returns { outcome: "merged", commit, catalog } or
   * { outcome: "up-to-date" }, where catalog is what the merge changed in the [versions]
   * of the version catalog.
   */
  merge({ source, message, repository, properties, catalog }) {
    if (/embargoed/i.test(message)) {
      throw new Error(`The message "${message}" names an embargoed branch`);
    }
    if (this.contains(source)) {
      return { outcome: "up-to-date" };
    }
    const target = this.head();
    const merging = gitTry(
      this.directory,
      "merge",
      "--no-commit",
      "--no-ff",
      "--quiet",
      source,
    );
    const mergeHead = gitTry(
      this.directory,
      "rev-parse",
      "--verify",
      "--quiet",
      "MERGE_HEAD",
    );
    if (mergeHead.code !== 0) {
      throw new Error(
        `Merging ${source} into ${target} failed: ${merging.stderr || merging.stdout}`,
      );
    }
    const keep = properties === "target" ? "HEAD" : source;
    if (
      gitTry(this.directory, "cat-file", "-e", `${keep}:${PROPERTIES}`).code ===
      0
    ) {
      this.git("checkout", keep, "--", PROPERTIES);
    }
    this.resolveCatalog(catalog === "target" ? "ours" : "theirs");
    const unresolved = this.git("diff", "--name-only", "--diff-filter=U")
      .split("\n")
      .filter(Boolean);
    if (unresolved.length > 0) {
      this.git("merge", "--abort");
      throw new TitledError(
        "Merge conflict",
        `Merging ${source} into the branch at ${target} conflicts in ${unresolved.join(", ")}: merge it by hand, and run it again. Nothing was pushed.`,
      );
    }
    this.git(
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--signoff",
      "--message",
      message,
    );
    const commit = this.head();
    this.created[repository].push(commit);
    const before = catalogVersions(
      gitRaw(this.directory, "show", `${target}:${CATALOG}`),
    );
    const after = catalogVersions(
      gitRaw(this.directory, "show", `${commit}:${CATALOG}`),
    );
    return {
      outcome: "merged",
      commit,
      catalog: Object.keys(after)
        .filter((key) => before[key] !== after[key])
        .map((key) => ({ key, from: before[key] ?? null, to: after[key] })),
    };
  }
}

/**
 * Fetches what the merges read: the OSS branches of the chains and, unless a ref stands in for
 * it (a dry run before the tag exists, which is not in OSS), the tag of each OSS release.
 */
function fetchOss({ directory, plans, ossRemote, ossUrl }) {
  const remotes = git(directory, "remote").split("\n");
  if (remotes.includes(ossRemote)) {
    git(directory, "remote", "set-url", ossRemote, ossUrl);
  } else {
    git(directory, "remote", "add", ossRemote, ossUrl);
  }
  const branches = [
    ...new Set(plans.flatMap((p) => p.merge.branches.map((b) => b.branch))),
  ];
  git(
    directory,
    "fetch",
    "--quiet",
    "--no-tags",
    ossRemote,
    ...branches.map(
      (branch) => `+refs/heads/${branch}:refs/remotes/${ossRemote}/${branch}`,
    ),
    ...plans
      .filter((p) => !p.merge.ref)
      .map((p) => `+refs/tags/${p.tag}:${tagRefOf(p.tag)}`),
  );
}

/**
 * The commit that the plan recorded for the ref, from the commercial repository, in the ref of
 * the tag: the merges read it as they read the tag. The commit is fetched by its name if the
 * clone does not have it, so a branch that moved since the plan changes nothing.
 */
function fetchCommercialRef({ directory, plan, commercialRemote }) {
  const { sha } = plan.merge.ref;
  const tagRef = tagRefOf(plan.tag);
  const local = gitTry(
    directory,
    "rev-parse",
    "--verify",
    "--quiet",
    `${sha}^{commit}`,
  );
  if (local.code !== 0) {
    git(
      directory,
      "fetch",
      "--quiet",
      "--no-tags",
      commercialRemote,
      `+${sha}:${tagRef}`,
    );
    return;
  }
  git(directory, "update-ref", tagRef, local.stdout);
}

function fetchCommercialTag({ directory, plan, commercialRemote }) {
  const tagRef = tagRefOf(plan.tag);
  const local = gitTry(
    directory,
    "rev-parse",
    "--verify",
    "--quiet",
    `refs/tags/${plan.tag}`,
  );
  if (local.code === 0) {
    git(directory, "update-ref", tagRef, local.stdout);
    return;
  }
  git(
    directory,
    "fetch",
    "--quiet",
    "--no-tags",
    commercialRemote,
    `+refs/tags/${plan.tag}:${tagRef}`,
  );
}

/**
 * The branches that a kind of release is merged forward through, for all the tags of the train
 * of that kind: the chain of the oldest tag, as each chain is the branches from the generation
 * of its tag to the newest one, so the others are the end of it. Anything else is an error, as
 * the plans were not made from the same generations.
 */
function chainOf(plans) {
  const longest = plans.reduce((a, b) =>
    b.merge.branches.length > a.merge.branches.length ? b : a,
  ).merge.branches;
  for (const plan of plans) {
    const own = plan.merge.branches.map((b) => b.branch).join(", ");
    const end = longest
      .slice(longest.length - plan.merge.branches.length)
      .map((b) => b.branch)
      .join(", ");
    if (own !== end) {
      throw new Error(
        `The branches of ${plan.tag} (${own}) are not the end of the branches of the oldest tag (${longest.map((b) => b.branch).join(", ")})`,
      );
    }
  }
  return longest;
}

/**
 * Merges the tags of a train of releases that were made public into their branches, and then
 * forward, in the clone of the commercial repository. Nothing is pushed. The plans are in the
 * order that the tags are merged, oldest first, and there is a plan with no merge for a hotfix.
 *
 * It is done in two steps, so that no tag is merged forward before the newer tags are in their
 * branches (a fix that is in a tag of an older branch can conflict with the newer branch, until
 * the tag of that branch, which has the fix and its resolution, is merged):
 *
 * 1. Each tag is merged into its own branch, oldest first: the OSS branch of an OSS release, the
 *    embargoed/lts branch of a long-term support one.
 * 2. Then everything is merged forward once. The long-term support branches first: each into the
 *    next (across). Then the OSS branches, each into the next (across), and then each generation
 *    of the commercial repository: its frozen branch merges the frozen one before it (across)
 *    and the OSS branch (down), and its active branch merges the active one before it (across)
 *    and its frozen branch (down).
 *
 * The OSS repository is only read for an OSS release. gradle.properties is the one of the
 * branch that is merged into (the tag into a branch, across), or of the source (down). The
 * version catalog is the one of the tag (the tag into a branch), of the target (across) or of
 * the source (down), where the two sides conflict. A branch that has the source in its history
 * already is not merged, so a run can be repeated.
 *
 * A dry run before a tag exists gives `plan.merge.ref` (a name and the commit that the plan
 * found): that commit, from the commercial repository for both kinds, is merged where the tag
 * would be, with the message of the tag, and nothing of OSS is read for the tag.
 *
 * It returns what was done, for the summary and for the push: the work refs of the branches
 * before and after, the merges, and the commits that were created in each repository.
 */
export function mergeTrain({
  directory,
  plans,
  ossUrl,
  commercialRemote = "origin",
  ossRemote = "oss",
}) {
  const merging = plans.filter((p) => p.merge);
  const name = plans.map((p) => p.tag).join(", ");
  if (merging.length === 0) {
    return {
      kind: "none",
      tag: name,
      branches: [],
      merges: [],
      created: { oss: [], commercial: [] },
    };
  }
  requireIdentity(directory);
  if (git(directory, "status", "--porcelain")) {
    throw new Error(
      `The working tree of ${path.resolve(directory)} is not clean, and the merges need a clean one`,
    );
  }
  const ossPlans = merging.filter((p) => p.merge.kind === "oss");
  const ltsPlans = merging.filter((p) => p.merge.kind !== "oss");
  if (ossPlans.length > 0) {
    fetchOss({ directory, plans: ossPlans, ossRemote, ossUrl });
  }
  for (const plan of merging) {
    if (plan.merge.ref) {
      fetchCommercialRef({ directory, plan, commercialRemote });
    } else if (plan.merge.kind !== "oss") {
      fetchCommercialTag({ directory, plan, commercialRemote });
    }
    git(
      directory,
      "update-ref",
      tagRefOf(plan.tag),
      git(directory, "rev-parse", `${tagRefOf(plan.tag)}^{commit}`),
    );
  }

  const merger = new Merger(directory);
  const branches = [];
  const start = (repository, branch, from, ref) => {
    if (
      gitTry(directory, "rev-parse", "--verify", "--quiet", from).code !== 0
    ) {
      throw new Error(`${from} does not exist in the clone`);
    }
    git(directory, "update-ref", ref, from);
    branches.push({
      repository,
      branch,
      ref,
      before: git(directory, "rev-parse", ref),
    });
  };
  const record = (mergeKind, repository, source, into, message, result) =>
    merger.merges.push({
      kind: mergeKind,
      repository,
      source,
      into,
      message,
      ...result,
    });

  const ossChain = ossPlans.length > 0 ? chainOf(ossPlans) : [];
  const ltsChain = ltsPlans.length > 0 ? chainOf(ltsPlans) : [];
  for (const g of ossChain) {
    start(
      "oss",
      g.branch,
      `refs/remotes/${ossRemote}/${g.branch}`,
      ossRef(g.branch),
    );
    for (const name of [g.frozen, g.active]) {
      start(
        "commercial",
        name,
        `refs/remotes/${commercialRemote}/${name}`,
        commercialRef(name),
      );
    }
  }
  for (const g of ltsChain) {
    start(
      "commercial",
      g.branch,
      `refs/remotes/${commercialRemote}/${g.branch}`,
      commercialRef(g.branch),
    );
  }

  // 1. each tag into its own branch, oldest first
  for (const plan of merging) {
    const oss = plan.merge.kind === "oss";
    const g = plan.merge.branches[0];
    const work = oss ? ossRef(g.branch) : commercialRef(g.branch);
    const repository = oss ? "oss" : "commercial";
    const message = `Merge tag '${plan.tag}' into ${oss ? g.branch : g.generation}`;
    merger.checkout(work);
    record(
      "tag",
      repository,
      plan.tag,
      g.branch,
      message,
      merger.merge({
        source: tagRefOf(plan.tag),
        message,
        repository,
        properties: "target",
        catalog: "source",
      }),
    );
    merger.save(work);
  }

  // 2. forward, once: long-term support, then OSS, then the frozen and active branches
  ltsChain.forEach((g, i) => {
    if (i === 0) {
      return;
    }
    const previous = ltsChain[i - 1];
    const message = `Merge branch '${previous.generation}' into ${g.generation}`;
    merger.checkout(commercialRef(g.branch));
    record(
      "across",
      "commercial",
      previous.branch,
      g.branch,
      message,
      merger.merge({
        source: commercialRef(previous.branch),
        message,
        repository: "commercial",
        properties: "target",
        catalog: "target",
      }),
    );
    merger.save(commercialRef(g.branch));
  });
  ossChain.forEach((g, i) => {
    if (i === 0) {
      return;
    }
    const previous = ossChain[i - 1];
    const message = `Merge branch '${previous.branch}' into ${g.branch}`;
    merger.checkout(ossRef(g.branch));
    record(
      "across",
      "oss",
      previous.branch,
      g.branch,
      message,
      merger.merge({
        source: ossRef(previous.branch),
        message,
        repository: "oss",
        properties: "target",
        catalog: "target",
      }),
    );
    merger.save(ossRef(g.branch));
  });
  ossChain.forEach((g, i) => {
    const previous = ossChain[i - 1];
    const down = `Merge branch '${g.branch}' into ${g.branch}`;
    for (const [name, source, before] of [
      [g.frozen, ossRef(g.branch), previous?.frozen],
      [g.active, commercialRef(g.frozen), previous?.active],
    ]) {
      merger.checkout(commercialRef(name));
      if (before) {
        const message = `Merge branch '${previous.branch}' into ${g.branch}`;
        record(
          "across",
          "commercial",
          before,
          name,
          message,
          merger.merge({
            source: commercialRef(before),
            message,
            repository: "commercial",
            properties: "target",
            catalog: "target",
          }),
        );
      }
      record(
        "down",
        "commercial",
        source === ossRef(g.branch) ? g.branch : g.frozen,
        name,
        down,
        merger.merge({
          source,
          message: down,
          repository: "commercial",
          properties: "source",
          catalog: "source",
        }),
      );
      merger.save(commercialRef(name));
    }
  });

  const after = (b) => git(directory, "rev-parse", b.ref);
  const tags = merging.map((p) => ({
    tag: p.tag,
    kind: p.merge.kind,
    tagRef: tagRefOf(p.tag),
    commit: git(directory, "rev-parse", tagRefOf(p.tag)),
    ref: p.merge.ref ?? null,
  }));
  const kinds = [...new Set(tags.map((t) => t.kind))];
  return {
    kind: kinds.length === 1 ? kinds[0] : "mixed",
    tag: name,
    tags,
    // what a train of one tag has always had
    ...(tags.length === 1
      ? { tagCommit: tags[0].commit, ref: tags[0].ref }
      : {}),
    branches: branches.map((b) => ({
      ...b,
      after: after(b),
      changed: after(b) !== b.before,
    })),
    merges: merger.merges,
    created: merger.created,
  };
}

/** Merges the tag of one release: a train of one. */
export function mergeTag({ plan, ...options }) {
  return mergeTrain({ plans: [plan], ...options });
}

/** The summary of the merges: in order, with what each changed in the version catalog. */
export function summaryOf(plans, result, dryRun) {
  const names = [plans].flat().map((p) => p.tag);
  const lines = [
    `### Merges of the ${names.length === 1 ? "tag" : "tags"} ${names.join(", ")}${dryRun ? " (dry run: nothing is pushed)" : ""}`,
    "",
  ];
  if (result.kind === "none") {
    lines.push("A hotfix is not merged.");
    return lines.join("\n");
  }
  const refs = new Map(
    (result.tags ?? []).filter((t) => t.ref).map((t) => [t.tag, t.ref]),
  );
  const rows = result.merges.map((m, i) => [
    i + 1,
    m.repository === "oss" ? "OSS" : "commercial",
    `\`${m.into}\``,
    m.kind === "tag"
      ? refs.has(m.source)
        ? `ref \`${refs.get(m.source).name}\` (stands in for the tag)`
        : `tag \`${m.source}\``
      : `\`${m.source}\` (${m.kind})`,
    `\`${m.message}\``,
    m.outcome === "merged"
      ? (m.catalog ?? [])
          .map((c) => `${c.key} ${c.from ?? "none"} to ${c.to}`)
          .join(", ") || "none"
      : "up to date, nothing merged",
  ]);
  lines.push(
    table(
      [
        "#",
        "Repository",
        "Into",
        "From",
        "Message",
        "Changes in the versions of the catalog",
      ],
      rows,
    ),
    "",
    "The version of gradle.properties of every branch stays as it was.",
  );
  return lines.join("\n");
}

export async function main() {
  const planFile =
    core.getInput("plan-file") ||
    path.join(process.env.RUNNER_TEMP ?? process.cwd(), DEFAULT_PLAN_FILE);
  const mergeFile =
    core.getInput("merge-file") ||
    path.join(process.env.RUNNER_TEMP ?? process.cwd(), DEFAULT_MERGE_FILE);
  // the plan of a train has the plans of its tags, oldest first, and the plan of a tag is one
  const read = JSON.parse(fs.readFileSync(planFile, "utf8"));
  const plans = read.tags ?? [read];
  const token = core.getInput("token");
  if (token) {
    core.setSecret(token);
  }
  authenticate(token);
  const server = (
    process.env.GITHUB_SERVER_URL || "https://github.com"
  ).replace(/\/+$/, "");
  const result = mergeTrain({
    directory: core.getInput("path") || ".",
    plans,
    ossUrl:
      core.getInput("oss-url") || `${server}/${plans[0].ossRepository}.git`,
    commercialRemote: core.getInput("commercial-remote") || "origin",
    ossRemote: core.getInput("oss-remote") || "oss",
  });
  fs.mkdirSync(path.dirname(mergeFile), { recursive: true });
  fs.writeFileSync(mergeFile, `${JSON.stringify(result, null, 2)}\n`);
  core.setOutput("merge-file", mergeFile);
  for (const m of result.merges) {
    core.info(`${m.kind}: ${m.message} (${m.outcome})`);
  }
  addSummary(
    summaryOf(
      plans,
      result,
      core.getInput("dry-run").trim().toLowerCase() === "true",
    ),
  );
}

if (isMain(import.meta.url)) {
  execute(main);
}
