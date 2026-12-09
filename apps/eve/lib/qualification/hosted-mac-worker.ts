import { StaticArtifactCandidate } from "../../../../packages/myapps/src/static-artifact.ts";
import { MAC_BUILD_WINDOW_MS } from '../../../../packages/myapps/src/static-build-claim.ts';
import { canonical } from '../../../../packages/myapps/src/contracts.ts';
import { ArtifactStagingRefused, stageArtifact } from "./artifact-staging.ts";
import { bareSha256 } from "./delivery-observer.ts";
import { candidateKey, type MacBuildRequest } from "./hosted-mac-build.ts";
import { MacJobRefused, verifyMacBuildJob, type MacJobClaims, type MacJobTrust } from "./hosted-mac-job.ts";

/**
 * MAC SIDE ONLY (run by scripts/private-beta/hosted-mac-worker.ts on the owner's Mac; never imported by a hosted route).
 *
 * One pass of the hosted build/preview duty, outbound HTTPS only (no listener):
 *  - for each build hosted is waiting for: build it with the Mac's pinned container and Mac-only issuer key (`build`), stage the exact bytes to
 *    the Mac's own loopback verifier, then upload inventory + claim + bytes to hosted (which re-verifies everything);
 *  - for each VERIFIED build without a private preview: read the FINAL verdict from the local verifier (a pure read; it never starts an
 *    evaluation) and, only for a PASS, upload the release manifest (bytes are already in the private store) as the private preview.
 * The verifier evaluation itself is driven by hosted MyEve through the mailbox (target verifier); this worker never evaluates or signs a verdict.
 */
export type MacBuildOutput = { inventory: unknown; lockSha256: string; claim: string; load(path: string): Promise<Uint8Array> };
export type MacWorkerDeps = {
  hosted: { origin: string; credential: string; fetch?: typeof fetch };
  verifier: { origin: string; credential: string; fetch?: typeof fetch };
  /** The Mac's OWN trust (installation, owner, pinned Factory result keys, build pins): every job is verified against it before anything runs. */
  trust: MacJobTrust;
  /** Durable single-use job claims on the Mac (fileMacJobClaims in production). */
  claims: MacJobClaims;
  build(request: MacBuildRequest): Promise<MacBuildOutput>;
  now?: () => number;
};
type Built = { artifact: StaticArtifactCandidate; output: MacBuildOutput; request: MacBuildRequest };
export type MacWorkerStep = { candidate: string; step: "BUILT_AND_STAGED" | "WAITING_FOR_VERDICT" | "VERDICT_NOT_PASS" | "PREVIEW_READY" | "REFUSED"; code?: string };

export function macWorker(deps: MacWorkerDeps) {
  const built = new Map<string, Built>();
  const hostedCall = async (method: string, path: string, body?: BodyInit, contentType = "application/json") => {
    const url = new URL(path, deps.hosted.origin);
    if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") throw new Error("HOSTED_ORIGIN_MUST_BE_HTTPS");
    const response = await (deps.hosted.fetch ?? fetch)(url, { method, redirect: "error", signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Bearer ${deps.hosted.credential}`, "cache-control": "no-store", ...(body !== undefined ? { "content-type": contentType } : {}) }, body });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  };
  /**
   * The verified, claimed build of one job. Order is fixed and fail-closed: verify the job (Factory-signed authority, ownership, pins, deadline)
   * -> reuse this job's own recorded output if it was already built -> otherwise (never for a job hosted already reports VERIFIED) take the
   * durable single-use claim -> only then Docker/signing (deps.build) -> record the output durably -> stage the exact bytes to the local verifier.
   */
  const prepare = async (request: MacBuildRequest, hostedState: string): Promise<Built> => {
    const now=deps.now?.()??Date.now(),encoded=request?.authority?.factoryResult?.encoded;
    if(typeof encoded!=='string'||encoded.length>1<<20)throw new MacJobRefused('MAC_JOB_RESULT_SHAPE');
    let issuedAt:number;
    try {issuedAt=Date.parse(JSON.parse(Buffer.from(encoded,'base64url').toString('utf8')).issuedAt);}catch {throw new MacJobRefused('MAC_JOB_RESULT_INVALID');}
    if(!Number.isFinite(issuedAt)||issuedAt>now)throw new MacJobRefused('MAC_JOB_RESULT_KEY_WINDOW');
    // Historical signature evidence may recover already recorded bytes, never authorize another build.
    const { claimKey } = verifyMacBuildJob(request, deps.trust, issuedAt);
    const cached = built.get(claimKey);
    if (cached) {
      if(canonical(cached.request)!==canonical(request))throw new MacJobRefused('MAC_JOB_STORED_BINDING');
      return cached;
    }
    let output: MacBuildOutput | null = await deps.claims.loadBuilt(claimKey);
    if (!output) {
      verifyMacBuildJob(request,deps.trust,now); // Fresh Docker/signing still requires the current bounded packaging window.
      if (hostedState === "VERIFIED") throw new MacJobRefused("MAC_JOB_NOT_RETAINED");
      if (await deps.claims.claim(claimKey, { candidate: request.candidate, requestId: request.binding.requestId, runId: request.binding.runId }) !== "CLAIMED")
        throw new MacJobRefused("MAC_JOB_ALREADY_CLAIMED");
      const fresh = await deps.build(request);
      const inventoryFiles = ((fresh.inventory as { files?: Array<{ path: string }> })?.files ?? []);
      const files: Array<{ path: string; bytes: Uint8Array }> = [];
      for (const f of inventoryFiles) files.push({ path: f.path, bytes: await fresh.load(f.path) });
      await deps.claims.saveBuilt(claimKey, { inventory: fresh.inventory, lockSha256: fresh.lockSha256, claim: fresh.claim, files });
      output = fresh;
    }
    let retained: {binding:unknown;builtAt:string};
    try {retained=JSON.parse(output.claim).payload;}catch {throw new MacJobRefused('MAC_JOB_STORED_BINDING');}
    const completed=Date.parse(retained?.builtAt);
    if(canonical(retained?.binding)!==canonical(request.binding)||!Number.isFinite(completed)||completed<issuedAt||completed>issuedAt+MAC_BUILD_WINDOW_MS||completed>(deps.now?.()??Date.now()))
      throw new MacJobRefused('MAC_JOB_STORED_BINDING');
    const pins = { sourceCommit: request.candidate.commit, sourceTree: request.candidate.tree, lockSha256: output.lockSha256 };
    const artifact = await StaticArtifactCandidate.retain(output.inventory, pins, output.load);
    // The exact bytes reach the Mac's own verifier directly (loopback), before hosted can hand off the evaluation.
    await stageArtifact({ origin: deps.verifier.origin, authorization: `Bearer ${deps.verifier.credential}`, fetch: deps.verifier.fetch,
      source: { inventory: output.inventory, pins, artifact },
      candidate: { ...request.candidate, buildArtifactSha256: bareSha256(artifact.artifactDigest) },
      binding: { projectSha256: request.projectSha256, sourceSha256: request.sourceSha256 } });
    const value = { artifact, output, request };
    built.set(claimKey, value);
    return value;
  };
  return {
    async once(): Promise<MacWorkerStep[]> {
      const steps: MacWorkerStep[] = [];
      const { builds } = await hostedCall("GET", "/api/factory-mailbox/v1/builds") as { builds: Array<{ request: MacBuildRequest; state: string; artifactSha256: string | null; previewReady: boolean }> };
      for (const item of builds) {
        const key = candidateKey(item.request?.candidate ?? { commit: "?", tree: "?" });
        if (item.state === "VERIFIED" && item.previewReady) continue;
        try { await prepare(item.request, item.state); }
        catch (error) {
          // A fabricated, replayed, foreign or expired job is refused before any Docker or signing; it never blocks the other jobs.
          if (error instanceof MacJobRefused) { steps.push({ candidate: key, step: "REFUSED", code: error.code }); continue; }
          // The verifier refusing a stale job's binding (a re-pin since it was requested) is that job's own refusal; it must not starve the jobs queued behind it.
          if (error instanceof ArtifactStagingRefused && error.code === "QDEV_ARTIFACT_STATUS_403") { steps.push({ candidate: key, step: "REFUSED", code: error.code }); continue; }
          throw error;
        }
        if (item.state !== "VERIFIED") {
          const b = await prepare(item.request, item.state);
          const begun = await hostedCall("POST", "/api/factory-mailbox/v1/builds", JSON.stringify({ schema: "myeve.hosted-mac-build-upload/v1", candidate: item.request.candidate,
            inventory: b.output.inventory, lockSha256: b.output.lockSha256, claim: b.output.claim })) as { missing: string[] };
          for (const path of begun.missing)
            await hostedCall("PUT", `/api/factory-mailbox/v1/builds/${key}/files/${path.split("/").map(encodeURIComponent).join("/")}`, Buffer.from(await b.output.load(path)), "application/octet-stream");
          await hostedCall("POST", `/api/factory-mailbox/v1/builds/${key}/complete`, "{}");
          steps.push({ candidate: key, step: "BUILT_AND_STAGED" });
          continue;
        }
        if (item.previewReady) continue;
        const b = await prepare(item.request, item.state), buildArtifactSha256 = bareSha256(b.artifact.artifactDigest);
        if (buildArtifactSha256 !== item.artifactSha256) throw new Error("MAC_BUILD_NOT_REPRODUCED");
        const response = await (deps.verifier.fetch ?? fetch)(deps.verifier.origin + "/qdev/v1/verdict", { method: "POST", redirect: "error", signal: AbortSignal.timeout(30_000),
          headers: { authorization: `Bearer ${deps.verifier.credential}`, "content-type": "application/json" },
          body: JSON.stringify({ candidate: { ...item.request.candidate, buildArtifactSha256 } }) });
        if (response.status !== 200) { steps.push({ candidate: key, step: "WAITING_FOR_VERDICT" }); continue; }
        const verdict = await response.json() as { verdict?: { outcome?: string } };
        if (verdict?.verdict?.outcome !== "PASS") { steps.push({ candidate: key, step: "VERDICT_NOT_PASS" }); continue; }
        const a = b.artifact, manifest = { schema: "myeve.qdev-static-release/v1", artifactDigest: a.artifactDigest, inventoryDigest: a.inventoryDigest,
          source: { ...a.source }, files: a.files.map(f => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })) };
        const begun = await hostedCall("POST", "/api/factory-mailbox/v1/previews", JSON.stringify({ schema: "myeve.hosted-preview-upload/v1", verdict, manifest })) as { artifactSha256: string; missing: string[] };
        for (const path of begun.missing)
          await hostedCall("PUT", `/api/factory-mailbox/v1/previews/${begun.artifactSha256}/files/${path.split("/").map(encodeURIComponent).join("/")}`, Buffer.from(await b.output.load(path)), "application/octet-stream");
        await hostedCall("POST", `/api/factory-mailbox/v1/previews/${begun.artifactSha256}/complete`, "{}");
        steps.push({ candidate: key, step: "PREVIEW_READY" });
      }
      return steps;
    },
  };
}
