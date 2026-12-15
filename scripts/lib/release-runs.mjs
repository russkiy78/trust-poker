// SPDX-License-Identifier: MIT OR Apache-2.0
// Which run of the Release workflow (.github/workflows/release.yml) a desktop release takes its
// installers from (scripts/publish-release.sh, docs/DEPLOYMENT.md A9).
//
//   node scripts/lib/release-runs.mjs problems < run.json   (gh run view <id> --json status,jobs)
//
// prints why the run cannot supply a release, nothing when it can.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The job that checks the app version against the tag and the live core. */
export const VERSION_JOB = 'Version, live core';

/**
 * Why a Release run cannot supply a release ([] when it can). It must have finished, its version
 * check and at least one build job must have succeeded, and no job may have failed. A build job
 * cancelled by hand (a platform stopped mid-run, then the others re-run) only leaves its installers
 * out; the required installers are checked when they are downloaded. A run cancelled before its
 * jobs started, such as the duplicate run of a re-pushed tag, has no jobs and supplies nothing.
 *
 * @param {{ status: string, jobs?: { name: string, conclusion: string }[] }} run
 * @returns {string[]}
 */
export function runProblems(run) {
  const jobs = run.jobs ?? [];
  const problems = [];
  if (run.status !== 'completed') problems.push(`not finished (${run.status})`);
  const version = jobs.find((j) => j.name === VERSION_JOB);
  if (version?.conclusion !== 'success') problems.push(`${VERSION_JOB}: ${version ? version.conclusion || 'not finished' : 'missing'}`);
  const builds = jobs.filter((j) => j.name !== VERSION_JOB);
  for (const j of builds) if (j.conclusion !== 'success' && j.conclusion !== 'cancelled') problems.push(`${j.name}: ${j.conclusion || 'not finished'}`);
  if (!builds.some((j) => j.conclusion === 'success')) problems.push('no build job succeeded');
  return problems;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== 'problems') {
    process.stderr.write('usage: node scripts/lib/release-runs.mjs problems < run.json\n');
    process.exit(2);
  }
  let s = '';
  process.stdin.on('data', (d) => (s += d)).on('end', () => process.stdout.write(runProblems(JSON.parse(s)).join(', ')));
}
