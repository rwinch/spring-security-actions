import { listMilestones, readFile, resolveRef, tagExists } from "./github.js";
import { call, parseRepository } from "./octokit.js";
import { TitledError } from "./run.js";
import { table } from "./summary.js";

export const DEFAULT_TRAIN_REPOSITORY = "spring-io/release-train";

// <major>.<minor>.<patch>, a fourth number for a hotfix (7.0.1.1), and a milestone or a release
// candidate (-M1, -RC2) at the end.
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?(?:-(M|RC)(\d+))?$/;

/** What follows from a version: its numbers, its generation and whether it is a hotfix. */
export function parseVersion(version) {
  const match = VERSION.exec(version);
  if (!match) {
    throw new TitledError(
      "Not a version",
      `"${version}" is not a version: expected <major>.<minor>.<patch>, with a fourth number for a hotfix, and -M<n> or -RC<n> for a milestone or a release candidate`,
    );
  }
  const [, major, minor, patch, hotfix, qualifier, number] = match;
  return {
    version,
    numbers: [major, minor, patch, hotfix ?? 0].map(Number),
    // a milestone is older than a release candidate, which is older than the release
    qualifier: [
      qualifier === "M" ? 0 : qualifier === "RC" ? 1 : 2,
      Number(number ?? 0),
    ],
    generation: `${major}.${minor}.x`,
    baseVersion: [major, minor, patch, hotfix].filter(Boolean).join("."),
    hotfix: hotfix !== undefined,
  };
}

/** Orders versions, the oldest first. */
export function compareVersions(a, b) {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (const [i, number] of [...x.numbers, ...x.qualifier].entries()) {
    const other = [...y.numbers, ...y.qualifier][i];
    if (number !== other) {
      return number - other;
    }
  }
  return 0;
}

/** The branch of a train, 2026.11.19, from its date: 2026-11-19 or 2026.11.19. */
export function trainBranchOf(value) {
  const branch = String(value).trim().replaceAll("-", ".");
  if (!/^\d{4}\.\d{2}\.\d{2}$/.test(branch)) {
    throw new TitledError(
      "Not a train",
      `"${value}" is not the date of a release train: expected 2026.11.19 or 2026-11-19`,
    );
  }
  return branch;
}

/**
 * The train of a milestone: the `Release Train: 2026.11.19` that is the first line of its
 * description, once its release has joined the train, and else its due date, which is the date
 * of the train for an OSS milestone (2026-11-19 is the train 2026.11.19). Undefined if it has
 * neither.
 */
export function trainOfMilestone(milestone, { useDueDate }) {
  const line = /^Release Train:\s*(\S+)\s*$/.exec(
    (milestone.description ?? "").split("\n")[0].trim(),
  );
  if (line && /^\d{4}\.\d{2}\.\d{2}$/.test(line[1])) {
    return line[1];
  }
  if (useDueDate && milestone.due_on) {
    // an instant: its date is the one in UTC
    return new Date(milestone.due_on)
      .toISOString()
      .slice(0, 10)
      .replaceAll("-", ".");
  }
  return undefined;
}

/**
 * The train of a version, from its milestone: the tag is the title of the milestone, in the OSS
 * repository for an OSS release, and else in the commercial one.
 */
export async function trainOfVersion(
  octokit,
  { version, ossRepository, commercialRepository },
) {
  const oss = (await listMilestones(octokit, ossRepository)).find(
    (m) => m.title === version,
  );
  const commercial = (await listMilestones(octokit, commercialRepository)).find(
    (m) => m.title === version,
  );
  const branch =
    (oss && trainOfMilestone(oss, { useDueDate: true })) ??
    (commercial && trainOfMilestone(commercial, { useDueDate: false }));
  if (!branch) {
    throw new TitledError(
      "No release train",
      !oss && !commercial
        ? `Neither ${ossRepository} nor ${commercialRepository} has the milestone ${version}, so its release train is not known: give the train. Nothing was changed.`
        : `The milestone ${version} has no "Release Train:" line in its description and, for an OSS release, no due date, so its release train is not known: give the train. Nothing was changed.`,
    );
  }
  return branch;
}

/** The versions of the project in a train, from release-versions.json. */
export async function readTrainVersions(
  octokit,
  { repository, branch, project },
) {
  const text = await readFile(
    octokit,
    repository,
    branch,
    "release-versions.json",
  );
  if (text === undefined) {
    throw new TitledError(
      "Release train not found",
      `${repository} has no branch ${branch} with a release-versions.json: the train has not been created. Nothing was changed.`,
    );
  }
  let versions;
  try {
    versions = JSON.parse(text)[project];
  } catch (error) {
    throw new TitledError(
      "Release train not read",
      `release-versions.json of ${branch} of ${repository} is not JSON: ${error.message}`,
    );
  }
  if (!Array.isArray(versions) || versions.length === 0) {
    throw new TitledError(
      "No versions in the train",
      `release-versions.json of the train ${branch} has no versions of the project ${project}. Nothing was changed.`,
    );
  }
  return [...new Set(versions)];
}

/**
 * Plans the post-publish of a train, and changes nothing: every version of the project in the
 * train, and what each needs.
 *
 * - The train is the input `train`, or the one of the milestone of the input `version`.
 * - Its versions are the ones of release-versions.json: all of them have to be published before
 *   anything is done, a hotfix too (it is not merged, but the whole train is released).
 * - Where the tag of a version is: the OSS repository if it has the milestone, and else the
 *   commercial one. A version with no milestone anywhere is not told from the others, unless
 *   it has a fourth number (a hotfix), and counts as missing.
 * - A version whose tag does not exist is missing. A dry run uses its release branch
 *   (release/<version>) of the commercial repository in place of the tag, and says that it is
 *   missing. If anything is missing, nothing is planned, and `proceed` is false, unless
 *   `processExisting` asks for what exists to be done.
 * - The plans of the versions are made as for one tag (`planOne`), oldest first.
 *
 * It returns { plan, notices }.
 */
export async function planTrain(
  {
    version = "",
    train = "",
    project,
    ossRepository,
    commercialRepository,
    releaseTrainRepository = DEFAULT_TRAIN_REPOSITORY,
    dryRun = false,
    processExisting = false,
    serverUrl = "https://github.com",
  },
  { octokit },
  planOne,
) {
  if (Boolean(version.trim()) === Boolean(train.trim())) {
    throw new TitledError(
      "Version or train",
      "Give the input version (a version of the train) or the input train (its date), and not both. Nothing was changed.",
    );
  }
  parseRepository(releaseTrainRepository);
  const branch = train.trim()
    ? trainBranchOf(train)
    : await trainOfVersion(octokit, {
        version: version.trim(),
        ossRepository,
        commercialRepository,
      });
  const listed = (
    await readTrainVersions(octokit, {
      repository: releaseTrainRepository,
      branch,
      project,
    })
  ).sort(compareVersions);
  const ossTitles = new Set(
    (await listMilestones(octokit, ossRepository)).map((m) => m.title),
  );
  const commercialTitles = new Set(
    (await listMilestones(octokit, commercialRepository)).map((m) => m.title),
  );

  const url = (repository, rest) => `${serverUrl}/${repository}/${rest}`;
  const versions = [];
  for (const name of listed) {
    const parsed = parseVersion(name);
    const kind = ossTitles.has(name)
      ? "oss"
      : parsed.hotfix
        ? "hotfix"
        : commercialTitles.has(name)
          ? "lts"
          : undefined;
    const repository =
      kind === "oss" ? ossRepository : kind ? commercialRepository : undefined;
    const exists = kind ? await tagExists(octokit, repository, name) : false;
    const releaseBranch = `release/${name}`;
    let ref = null;
    if (kind && !exists && dryRun) {
      const sha = await resolveRef(
        octokit,
        commercialRepository,
        releaseBranch,
      );
      ref = sha ? { name: releaseBranch, sha } : null;
    }
    const status = exists ? "tag" : ref ? "ref" : "missing";
    versions.push({
      version: name,
      generation: parsed.generation,
      kind: kind ?? null,
      repository: repository ?? null,
      status,
      reason:
        status !== "missing"
          ? undefined
          : kind
            ? `the tag ${name} does not exist in ${repository}${dryRun ? `, and ${commercialRepository} has no branch ${releaseBranch}` : ""}`
            : `no milestone ${name} was found in ${ossRepository} or in ${commercialRepository}`,
      ref,
      links:
        status === "tag"
          ? [[`tag ${name}`, url(repository, `releases/tag/${name}`)]]
          : [
              ...(repository
                ? [[`where the tag will be`, url(repository, "tags")]]
                : [
                    ["milestones of OSS", url(ossRepository, "milestones")],
                    [
                      "milestones of commercial",
                      url(commercialRepository, "milestones"),
                    ],
                  ]),
              ...(ref
                ? [
                    [
                      `branch ${releaseBranch}`,
                      url(commercialRepository, `tree/${releaseBranch}`),
                    ],
                  ]
                : []),
            ],
    });
  }

  const missing = versions.filter((v) => v.status === "missing");
  const proceed = missing.length === 0 || processExisting;
  const notices = [];
  const plans = [];
  if (proceed) {
    for (const entry of versions.filter((v) => v.status !== "missing")) {
      const parsed = parseVersion(entry.version);
      const { plan: one, notices: more } = await planOne({
        releaseVersion: entry.version,
        baseVersion: parsed.baseVersion,
        generation: parsed.generation,
        hotfix: parsed.hotfix,
        ref: entry.ref ? entry.ref.name : "",
      });
      plans.push(one);
      notices.push(...more);
    }
  }
  for (const entry of missing) {
    notices.push({
      level: proceed ? "warning" : "error",
      title: "Tag missing",
      message: `${entry.version}: ${entry.reason}`,
    });
  }
  return {
    plan: {
      train: branch,
      trainRepository: releaseTrainRepository,
      project,
      version: version.trim() || null,
      dryRun,
      processExisting,
      ossRepository,
      commercialRepository,
      complete: versions.every((v) => v.status === "tag"),
      proceed,
      versions,
      missing: missing.map((v) => v.version),
      tags: plans,
      deleteBranches: [...new Set(plans.flatMap((p) => p.deleteBranches))],
      copyMilestones: plans.filter((p) => p.copy).map((p) => p.tag),
    },
    notices,
  };
}

const KINDS = { oss: "OSS", hotfix: "Hotfix", lts: "Long-term support" };

const STATUSES = {
  tag: "published",
  ref: "not published, the release branch stands in for the tag",
  missing: "**missing**",
};

/**
 * The summary of the plan of a train: the versions by generation, with a link to each tag that
 * exists and, for each that does not, to where it will be.
 */
export function summaryOf(plan) {
  const lines = [
    `### Release train ${plan.train} of ${plan.project}: Post Publish${plan.dryRun ? " (dry run)" : ""}`,
    "",
  ];
  const unpublished = plan.versions.filter((v) => v.status === "ref");
  if (plan.missing.length === 0 && unpublished.length === 0) {
    lines.push(`All ${plan.versions.length} versions of the train are there.`);
  } else if (plan.missing.length === 0) {
    lines.push(
      `Not published yet, so a release branch stands in for the tag: ${unpublished.map((v) => v.version).join(", ")}. A real run waits until they are.`,
    );
  } else if (plan.proceed) {
    lines.push(
      `Missing: ${plan.missing.join(", ")}. Only what exists is processed, as it was asked for.`,
    );
  } else {
    lines.push(
      `**Nothing was done: ${plan.missing.length} of the ${plan.versions.length} versions of the train ${plan.missing.length === 1 ? "is" : "are"} missing** (${plan.missing.join(", ")}). ${plan.dryRun ? "A real run waits for them, and starts again when the tag of the last one is pushed." : "It starts again when the tag of the last one is pushed, or by hand to process what exists."}`,
    );
  }
  const byGeneration = [...plan.versions].sort(
    (a, b) =>
      compareVersions(
        `${a.generation.replace(".x", ".0")}`,
        `${b.generation.replace(".x", ".0")}`,
      ) || compareVersions(a.version, b.version),
  );
  lines.push(
    "",
    table(
      ["Generation", "Version", "Kind", "Tag", "Links"],
      byGeneration.map((v) => [
        v.generation,
        `\`${v.version}\``,
        v.kind ? KINDS[v.kind] : "unknown",
        STATUSES[v.status],
        v.links.map(([text, link]) => `[${text}](${link})`).join(", "),
      ]),
    ),
  );
  for (const v of plan.versions.filter((x) => x.status === "missing")) {
    lines.push("", `- \`${v.version}\`: ${v.reason}`);
  }
  return lines.join("\n");
}
