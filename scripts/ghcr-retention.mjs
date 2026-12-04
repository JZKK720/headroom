#!/usr/bin/env node
/**
 * GHCR version retention.
 *
 * Keeps only the N most recent *build stacks* per container package and prunes
 * everything older, without breaking a tag that is still meant to resolve.
 *
 * A "build stack" is one `docker buildx --push` run: the tagged index manifest
 * plus the per-platform image manifests it references. Those children are
 * untagged in the GitHub API, so a naive "delete untagged" sweep silently
 * breaks `:latest`; this script resolves index children first and treats
 * parent + children as one atomic unit.
 *
 * Always protected:
 *   - every version in the newest KEEP_WAVES build stacks
 *   - the newest version carrying each release-style tag (v1.2.3, latest,
 *     latest-rc, nightly, ...). Churn tags (sha-<c>, sha256-<digest>, bare
 *     40-hex, amd64-<sha>, arm64-<sha>) do not earn a slot.
 *   - index children of anything protected above
 *   - digests listed in PROTECTED_DIGESTS
 *
 * Deletion is opt-in: without DELETE=true the run only reports.
 */

const API = 'https://api.github.com';
const REGISTRY = 'https://ghcr.io';
const { pathToFileURL } = await import('node:url');

const env = (k, d = '') => (process.env[k] ?? d).toString().trim();

const TOKEN = env('GH_TOKEN') || env('GITHUB_TOKEN') || env('GHCR_TOKEN');
const OWNER = env('GHCR_OWNER') || env('GITHUB_REPOSITORY_OWNER');
const KEEP_WAVES = Number(env('KEEP_WAVES', '3'));
const GRACE_HOURS = Number(env('GRACE_HOURS', '6'));
const WAVE_GAP_MINUTES = Number(env('WAVE_GAP_MINUTES', '30'));
const CONCURRENCY = Number(env('CONCURRENCY', '8'));
const MAX_DELETE = Number(env('MAX_DELETE', '4000'));
const DELETE = env('DELETE').toLowerCase() === 'true';
const ALL_PACKAGES = env('ALL_PACKAGES').toLowerCase() === 'true';
// DISCOVER=true probes CANDIDATE_PACKAGES through the user-scoped endpoint and
// keeps the ones that exist. Needed because `/repos/{repo}/packages` 404s for
// user-scoped GHCR packages even though the repo's token can manage them.
const DISCOVER = env('DISCOVER').toLowerCase() === 'true';
const CANDIDATE_PACKAGES = env('CANDIDATE_PACKAGES')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PACKAGES = env('PACKAGES')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const PROTECT_RELEASE_TAGS = env('PROTECT_RELEASE_TAGS', 'true').toLowerCase() !== 'false';
// Tags that must always resolve, regardless of PROTECT_RELEASE_TAGS. `latest` is
// what every deploy manifest and compose file pulls, so it never loses its slot.
const ALWAYS_PROTECT_TAGS = new Set(
  env('ALWAYS_PROTECT_TAGS', 'latest')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);
const PROTECTED_DIGESTS = new Set(
  env('PROTECTED_DIGESTS')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

// Pure build churn: never earns an "always keep newest" slot.
const CHURN_TAG = [
  /^sha-[0-9a-f]{4,40}$/i,
  /^sha256-[0-9a-f]{64}$/i,
  /^[0-9a-f]{40}(-.*)?$/i, // bare commit digest, optionally suffixed (-matrix-acpx)
  /^(amd64|arm64|arm|386)-[0-9a-f]{4,40}$/i,
  /^pkg-[0-9a-f]{16,64}$/i, // hash-named e2e fixtures
];

const CHURN_SUFFIX = /^(.+)-([0-9a-f]{6,40})$/i;

const isChurnTag = (t) => CHURN_TAG.some((re) => re.test(t));

/**
 * Churn that only makes sense with the package's own tag list:
 *   - `code-slim-56c7d4a` is a per-commit variant of the real `code-slim`
 *   - `main-17e48caf8a91` is churn even without a bare `main`, because a 12-char
 *     hex suffix is never a human-authored version
 */
function buildChurnTest(tags) {
  const known = new Set(tags);
  return (t) => {
    if (isChurnTag(t)) return true;
    const m = CHURN_SUFFIX.exec(t);
    if (!m) return false;
    return known.has(m[1]) || m[2].length >= 12;
  };
}

function fail(msg) {
  console.error(`ghcr-retention: ${msg}`);
  process.exit(2);
}

function validateEnv() {
  if (!TOKEN) return fail('GH_TOKEN / GITHUB_TOKEN is required');
  if (!OWNER) return fail('GHCR_OWNER or GITHUB_REPOSITORY_OWNER is required');
  if (!ALL_PACKAGES && PACKAGES.length === 0 && !(DISCOVER && CANDIDATE_PACKAGES.length)) {
    return fail(
      'Set PACKAGES=name1,name2, or ALL_PACKAGES=true, or DISCOVER=true with CANDIDATE_PACKAGES=name1,name2'
    );
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function gh(path, { method = 'GET', allow404 = false } = {}) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ghcr-retention',
      },
    });
    if (res.status === 404 && allow404) return null;
    if (res.status === 204) return true;
    if (res.ok) return res.json();
    if (res.status === 403 || res.status === 429 || res.status >= 500) {
      const retry = Number(res.headers.get('retry-after') || 0);
      await sleep(retry > 0 ? retry * 1000 : 2000 * 2 ** attempt);
      continue;
    }
    throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
  }
  throw new Error(`${method} ${path} -> retries exhausted`);
}

async function paginate(path) {
  const out = [];
  for (let page = 1; page <= 100; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const chunk = await gh(`${path}${sep}per_page=100&page=${page}`);
    if (!chunk?.length) break;
    out.push(...chunk);
    if (chunk.length < 100) break;
  }
  return out;
}

const tokenCache = new Map();

/** Pull token so private packages resolve too. */
async function pullToken(repo) {
  if (tokenCache.has(repo)) return tokenCache.get(repo);
  const res = await fetch(`${REGISTRY}/token?service=ghcr.io&scope=repository:${repo}:pull`, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  });
  const token = res.ok ? (await res.json()).token : null;
  tokenCache.set(repo, token);
  return token;
}

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

/** Child digests when `ref` (tag, or digest for untagged manifests) is an index. */
async function indexChildren(pkg, ref) {
  const repo = `${OWNER.toLowerCase()}/${pkg}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = await pullToken(repo);
    const res = await fetch(`${REGISTRY}/v2/${repo}/manifests/${encodeURIComponent(ref)}`, {
      headers: {
        Accept: MANIFEST_ACCEPT,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    if (res.status === 401 && attempt === 0) {
      tokenCache.delete(repo);
      continue;
    }
    if (!res.ok) return [];
    const body = await res.json();
    return Array.isArray(body.manifests) ? body.manifests.map((m) => m.digest) : [];
  }
  return [];
}

/**
 * Enumerate this repository's own container packages.
 *
 * Package ownership is not always exposed: `/repos/{repo}/packages` 404s for
 * user-scoped GHCR packages, but a repository's App token can still read and
 * delete the versions (verified: DELETE -> 204). So the caller supplies the
 * names, and DISCOVER=true probes candidate names through the user-scoped
 * endpoint, which is the one that actually answers for these packages.
 */
async function listPackages({ discover = false, candidates = [] } = {}) {
  const named = new Set(PACKAGES);
  if (ALL_PACKAGES) {
    return paginate('/user/packages?package_type=container').then((p) => p.map((x) => x.name));
  }
  if (!discover || candidates.length === 0) return [...named];

  let cursor = 0;
  const probe = async () => {
    while (cursor < candidates.length) {
      const name = candidates[cursor++];
      if (named.has(name)) continue;
      const got = await gh(`/user/packages/container/${encodeURIComponent(name)}`, {
        allow404: true,
      });
      if (got) named.add(name);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, probe));
  return [...named];
}

function clusterWaves(versionsDesc, gapMinutes = WAVE_GAP_MINUTES) {
  const waves = [];
  let current = [];
  for (const v of versionsDesc) {
    if (current.length === 0) {
      current = [v];
      continue;
    }
    const gapMin = (current.at(-1).createdMs - v.createdMs) / 60000;
    if (gapMin > gapMinutes) {
      waves.push(current);
      current = [v];
    } else {
      current.push(v);
    }
  }
  if (current.length) waves.push(current);
  return waves;
}

/**
 * Resolve index children for every protected version. Tagged versions resolve
 * by tag; untagged ones must resolve by digest, otherwise an index kept by
 * wave membership would lose children we cannot see in the version list.
 */
async function resolveChildren(pkg, byDigest, keep, resolved) {
  for (;;) {
    const batch = [...keep.keys()].filter((d) => !resolved.has(d));
    if (!batch.length) return resolved;
    let cursor = 0;
    const worker = async () => {
      while (cursor < batch.length) {
        const d = batch[cursor++];
        const v = byDigest.get(d);
        resolved.set(d, await indexChildren(pkg, v.tags[0] ?? d));
      }
    };
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(CONCURRENCY, batch.length)) }, worker)
    );
  }
}

/**
 * Pure retention planner: given the version list and the already-resolved
 * index children, decide what to keep. Kept pure so the invariants can be
 * unit-tested without network access.
 *
 * @param {Array<{id:number,digest:string,createdMs:number,tags:string[]}>} versions newest first
 * @param {Map<string,string[]>} childrenByDigest index digest -> child digests
 */
function computePlan(versions, childrenByDigest, opts = {}) {
  const {
    keepWaves: keepWavesCount = KEEP_WAVES,
    graceHours = GRACE_HOURS,
    waveGapMinutes = WAVE_GAP_MINUTES,
    protectReleaseTags = PROTECT_RELEASE_TAGS,
    alwaysProtectTags = ALWAYS_PROTECT_TAGS,
    protectedDigests = PROTECTED_DIGESTS,
  } = opts;

  const byDigest = new Map(versions.map((v) => [v.digest, v]));
  const waves = clusterWaves(versions, waveGapMinutes);

  const keep = new Map();
  const add = (v, reason) => {
    if (v && !keep.has(v.digest)) keep.set(v.digest, reason);
  };

  const keptWaves = waves.slice(0, keepWavesCount);
  keptWaves.forEach((wave, i) => wave.forEach((v) => add(v, `wave-${i + 1}`)));

  // Newest version per release-style tag. protectReleaseTags=false narrows
  // retention to pure recency, which also retires superseded release tags.
  if (protectReleaseTags) {
    const newestForTag = new Map();
    for (const v of versions) {
      for (const t of v.tags) {
        if (newestForTag.has(t)) continue;
        newestForTag.set(t, v);
      }
    }
    const churn = buildChurnTest([...newestForTag.keys()]);
    for (const [t, v] of newestForTag) {
      if (churn(t)) continue;
      add(v, `tag:${t}`);
    }
  }

  // ALWAYS_PROTECT_TAGS are exempt from churn classification and from the
  // protectReleaseTags switch: a deploy still pinned to `:latest` must resolve.
  for (const v of versions) {
    for (const t of v.tags) {
      if (alwaysProtectTags.has(t)) add(v, `tag:${t}`);
    }
  }

  // Kept indexes protect their children. A child can itself be a tagged index,
  // so iterate until the protected set stops growing.
  for (let pass = 0; pass < 8; pass++) {
    const before = keep.size;
    for (const [digest, children] of childrenByDigest) {
      if (!keep.has(digest)) continue;
      for (const child of children) add(byDigest.get(child), `child-of:${digest.slice(7, 19)}`);
    }
    if (keep.size === before) break;
  }

  for (const d of protectedDigests) add(byDigest.get(d), 'protected-digest');

  const cutoff = keptWaves.length
    ? keptWaves.at(-1).reduce((min, v) => Math.min(min, v.createdMs), Infinity) -
      graceHours * 3600 * 1000
    : Infinity;

  const wouldDelete = (v) => !keep.has(v.digest) && v.createdMs < cutoff;

  return {
    waves,
    keep,
    cutoff,
    candidates: versions.filter(wouldDelete),
  };
}

async function planPackage(pkg) {
  const versions = (
    await paginate(`/user/packages/container/${encodeURIComponent(pkg)}/versions`)
  ).map((v) => ({
    id: v.id,
    digest: v.name,
    createdMs: Date.parse(v.created_at),
    tags: v.metadata?.container?.tags ?? [],
  }));
  versions.sort((a, b) => b.createdMs - a.createdMs);

  // Resolve children of everything the pure planner would keep. The planner is
  // re-run after each fetch batch because protecting a child can protect more.
  const childrenByDigest = new Map();
  let plan = computePlan(versions, childrenByDigest);
  for (let pass = 0; pass < 8; pass++) {
    const unresolved = [...plan.keep.keys()].filter((d) => !childrenByDigest.has(d));
    if (!unresolved.length) break;
    const byDigest = new Map(versions.map((v) => [v.digest, v]));
    let cursor = 0;
    const worker = async () => {
      while (cursor < unresolved.length) {
        const d = unresolved[cursor++];
        childrenByDigest.set(d, await indexChildren(pkg, byDigest.get(d).tags[0] ?? d));
      }
    };
    await Promise.all(
      Array.from({ length: Math.max(1, Math.min(CONCURRENCY, unresolved.length)) }, worker)
    );
    plan = computePlan(versions, childrenByDigest);
  }

  return {
    pkg,
    versions,
    stacks: plan.waves.length,
    keep: plan.keep,
    candidates: plan.candidates,
  };
}

async function main() {
  validateEnv();
  const packages = await listPackages({ discover: DISCOVER, candidates: CANDIDATE_PACKAGES });
  if (packages.length === 0) fail('No matching container packages found for this token');
  const summary = [];
  let budget = MAX_DELETE;

  for (const pkg of packages) {
    let plan;
    try {
      plan = await planPackage(pkg);
    } catch (e) {
      console.error(`! ${pkg}: ${e.message || e}`);
      summary.push({ pkg, error: String(e.message || e) });
      continue;
    }

    const row = {
      pkg,
      versions: plan.versions.length,
      stacks: plan.stacks,
      keep: plan.keep.size,
      delete: plan.candidates.length,
      deleted: 0,
      failed: 0,
    };

    if (DELETE) {
      const todo = plan.candidates.slice(0, Math.max(0, budget));
      if (todo.length < plan.candidates.length) {
        console.warn(`! ${pkg}: MAX_DELETE budget stops after ${todo.length} of ${row.delete}`);
      }
      let i = 0;
      const worker = async () => {
        while (i < todo.length) {
          const v = todo[i++];
          try {
            await gh(`/user/packages/container/${encodeURIComponent(pkg)}/versions/${v.id}`, {
              method: 'DELETE',
              allow404: true,
            });
            row.deleted++;
          } catch (e) {
            row.failed++;
            console.error(`! ${pkg}/${v.id}: ${e.message || e}`);
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.max(1, Math.min(CONCURRENCY, todo.length)) }, worker)
      );
      budget -= row.deleted;
    }

    summary.push(row);
    console.log(
      `${DELETE ? 'pruned  ' : 'would   '}${pkg.padEnd(34)} ` +
        `versions=${String(row.versions).padStart(4)} stacks=${String(row.stacks).padStart(3)} ` +
        `keep=${String(row.keep).padStart(4)} ` +
        `${DELETE ? 'deleted' : 'delete'}=${String(DELETE ? row.deleted : row.delete).padStart(4)}` +
        (row.failed ? ` failed=${row.failed}` : '')
    );
  }

  const totals = summary.reduce(
    (a, r) => ({
      versions: a.versions + (r.versions ?? 0),
      keep: a.keep + (r.keep ?? 0),
      delete: a.delete + (r.delete ?? 0),
      deleted: a.deleted + (r.deleted ?? 0),
      failed: a.failed + (r.failed ?? 0),
    }),
    { versions: 0, keep: 0, delete: 0, deleted: 0, failed: 0 }
  );

  console.log(
    `\n${DELETE ? 'DELETED' : 'WOULD DELETE'} ${DELETE ? totals.deleted : totals.delete} ` +
      `of ${totals.versions} versions (keep ${totals.keep}${
        totals.failed ? `, failed ${totals.failed}` : ''
      })`
  );

  const fs = await import('node:fs');
  fs.writeFileSync(
    'ghcr-retention-report.json',
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        owner: OWNER,
        keepWaves: KEEP_WAVES,
        graceHours: GRACE_HOURS,
        waveGapMinutes: WAVE_GAP_MINUTES,
        dryRun: !DELETE,
        totals,
        packages: summary,
      },
      null,
      2
    )
  );

  if (totals.failed > 0) process.exit(1);
}

const invokedDirectly =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { computePlan, clusterWaves, isChurnTag, buildChurnTest };
