import { AsyncLocalStorage } from "node:async_hooks";
import { Readable } from "node:stream";
import { Sandbox } from "@vercel/sandbox";
import { defineSandboxProvider, type SandboxConnection } from "eve/sandbox/provider";
import type { SandboxNetworkPolicy, SandboxProcess } from "eve/sandbox";
import { consumeComputerProvisionAuthority, type AuthorizedAction } from "./action-gateway.ts";
import type { Preparation } from "./computer-template-lifecycle.ts";
import { computerProviderCredentials } from "./computer-template-vercel.ts";
import { ComputerResourceStore, computerResourceEnvironment, resourceTags, type ComputerResource } from "./computer-resource-store.ts";
import { assertOwnedComputer, findOwnedComputer } from "./computer-resource-provider.ts";

const grants = new AsyncLocalStorage<{ preparation: Preparation; authority: AuthorizedAction; revalidate: () => Promise<void>; consumed: boolean; resource?: ComputerResource }>();
export class ComputerSandboxAuthorityRequired extends Error {
  constructor() { super("Computer session creation requires current Action Gateway authority."); this.name = "ComputerSandboxAuthorityRequired"; }
}
export async function withPreparedComputer<T>(preparation: Preparation, authority: AuthorizedAction, parameters: Record<string, unknown>, work: () => Promise<T>): Promise<T> {
  const revalidate=await consumeComputerProvisionAuthority(authority, parameters);
  return grants.run({ preparation, authority, revalidate, consumed: false }, work);
}
/** Only the canonical provision adapter has the consumed creation grant. */
export async function bindPreparedComputer(ownerId: string, sessionId: string, runId: string) {
  const grant = grants.getStore();
  if (!grant || grant.consumed || grant.resource || !grant.preparation.templateId) throw new ComputerSandboxAuthorityRequired();
  grant.resource = await new ComputerResourceStore().establish({ ownerId, sessionId, runId, environment: computerResourceEnvironment(),
    provisionId: grant.authority.authorityId, preparationId: grant.preparation.id, snapshotId: grant.preparation.templateId });
  return grant.resource;
}
type ComputerExtensions = {
  readonly id: string;
  setNetworkPolicy(policy: SandboxNetworkPolicy): Promise<void>;
};

function computerConnection(sandbox: Sandbox, row: ComputerResource): SandboxConnection<ComputerExtensions> {
  async function active(signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!await new ComputerResourceStore().executable(row)) throw new Error("Computer resource is no longer executable.");
    signal?.throwIfAborted();
  }
  const setNetworkPolicy = async (policy: SandboxNetworkPolicy) => {
    await active();
    if (typeof policy === "string") return void await sandbox.update({ networkPolicy: policy });
    if (policy.allow && !Array.isArray(policy.allow)) throw new Error("Unsupported Computer network rule.");
    await sandbox.update({
      networkPolicy: {
        allow: policy.allow ? [...(policy.allow as readonly string[])] : undefined,
        subnets: policy.subnets && { allow: policy.subnets.allow && [...policy.subnets.allow], deny: policy.subnets.deny && [...policy.subnets.deny] },
      },
    });
  };
  return {
    workspaceRoot: "/workspace",
    extensions: { id: row.resource_name, setNetworkPolicy },
    async spawn(options): Promise<SandboxProcess> {
      if (options.stdin) throw new Error("Computer sandbox does not support writable stdin.");
      await active(options.signal);
      const command = await sandbox.runCommand({ cmd: "bash", args: ["-lc", options.command],
        cwd: options.workingDirectory, detached: true, env: { ...options.env }, signal: options.signal });
      const encoder = new TextEncoder();
      let out!: ReadableStreamDefaultController<Uint8Array>, err!: ReadableStreamDefaultController<Uint8Array>;
      const stdout = new ReadableStream<Uint8Array>({ start(controller) { out = controller; } });
      const stderr = new ReadableStream<Uint8Array>({ start(controller) { err = controller; } });
      const kill = () => command.kill();
      const abort = () => { void kill().catch(() => {}); };
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
      const logs = (async () => {
        try {
          for await (const chunk of command.logs()) (chunk.stream === "stdout" ? out : err).enqueue(encoder.encode(chunk.data));
          out.close();
          err.close();
        } catch (error) {
          out.error(error);
          err.error(error);
          throw error;
        } finally {
          options.signal?.removeEventListener("abort", abort);
        }
      })();
      void logs.catch(() => {});
      return { stdout, stderr, kill, async wait() { const result = await command.wait(); await logs; return { exitCode: result.exitCode }; } };
    },
    async readFile({ path, signal }) {
      await active(signal);
      const stream = await sandbox.readFile({ path });
      return stream ? Readable.toWeb(stream as Readable) as ReadableStream<Uint8Array> : null;
    },
    async writeFiles({ files, signal }) {
      await active(signal);
      await sandbox.writeFiles(files.map(({ path, content }) => ({ path, content: Buffer.from(content) })));
    },
    async removePath({ path, signal, force, recursive }) {
      await active(signal);
      await sandbox.fs.rm(path, { force, recursive, signal });
    },
    async stop() { throw new Error("Stop Computers through the governed Computer lifecycle."); },
  };
}
type ComputerOpenOptions = { networkPolicy?: SandboxNetworkPolicy };
type ComputerArtifact = { files: { path: string; base64: string }[] };
export const computerSandboxBackend = {
  name: "myeve-computer-v1",
  async prewarm() { return {reused:false}; },
  async create(input: { sessionKey: string; existingMetadata?: { lifecycleId?: string } }) {
    const grant = grants.getStore();
    if (!grant?.resource && typeof input.existingMetadata?.lifecycleId === "string") {
      const store = new ComputerResourceStore();
      const rows = await store.database.query(`SELECT * FROM computer_resource_lifecycles WHERE id=$1 AND runtime_session_id=$2 AND environment=$3 AND state='active'`,
        [input.existingMetadata.lifecycleId,input.sessionKey,computerResourceEnvironment()]);
      if (rows.length !== 1) throw new Error("Computer reconnect binding is unavailable.");
      const row=rows[0] as ComputerResource;
      if (grant) { await grant.revalidate(); if (grant.authority.target.account!==row.owner_id) throw new ComputerSandboxAuthorityRequired(); grant.consumed=true; }
      if (!await store.executable(row)) throw new Error("Computer reconnect is fenced.");
      const sandbox=await findOwnedComputer(row);
      if (!sandbox || sandbox.status !== "running") throw new Error("Computer resource is not running.");
      return { connection: computerConnection(sandbox, row), state: { lifecycleId: row.id } };
    }
    if (!grant || grant.consumed || !grant.resource || grant.preparation.state !== "READY"
      || grant.authority.signal?.aborted || Date.now()>=grant.authority.expiresAt) throw new ComputerSandboxAuthorityRequired();
    grant.consumed = true;
    let row = grant.resource;
    const store = new ComputerResourceStore();
    // Exclusive creation: never look up and retag a caller-named resource.
    const deadlines=await store.database.query(`SELECT extract(epoch FROM least(s.expires_at,coalesce(r.deadline_at,s.expires_at))-now())*1000 AS remaining
      FROM computer_sessions s JOIN task_runs r ON r.id=s.run_id AND r.owner_id=s.owner_id
      JOIN computer_resource_lifecycles l ON l.computer_session_id=s.id
      WHERE l.id=$1 AND l.state='provisioning' AND l.version=$2 AND l.provision_until>now() AND s.status='provisioning'`,[row.id,row.version]);
    const timeout=Math.floor(Number(deadlines[0]?.remaining));
    if(!Number.isFinite(timeout)||timeout<1000) throw new Error("Computer creation deadline expired.");
    await grant.revalidate();
    const sandbox = await Sandbox.create({ ...computerProviderCredentials(), name: row.resource_name, persistent: true,
      resources:{vcpus:2},timeout,source:{type:"snapshot",snapshotId:row.source_snapshot_id},networkPolicy:"deny-all",
      tags:resourceTags(row),signal:grant.authority.signal });
    assertOwnedComputer(sandbox,row);
    await grant.revalidate();
    row = await store.activate(row,sandbox.currentSession().sessionId);
    return { connection: computerConnection(sandbox, row), state: { lifecycleId: row.id } };
  },
};

export const ComputerSandbox = defineSandboxProvider<{}, ComputerOpenOptions, ComputerArtifact, { lifecycleId: string }, ComputerExtensions>({
  name: "myeve-computer-v1",
  environment() {
    return {
      async prepare(ctx) {
        const paths = await ctx.files.list();
        const files = await Promise.all(paths.map(async path => ({
          path, base64: Buffer.from(await ctx.files.read(path)).toString("base64"),
        })));
        return { files };
      },
      async start(ctx, options, artifact) {
        const opened = await computerSandboxBackend.create({ sessionKey: ctx.session.id });
        const { connection } = opened;
        if (options?.networkPolicy) await connection.extensions!.setNetworkPolicy(options.networkPolicy);
        if (artifact.files.length) {
          const workspace = artifact.files.filter(file => file.path.startsWith("workspace/")).map(file => ({
            path: `/${file.path}`, content: Buffer.from(file.base64, "base64"),
          }));
          const skills = artifact.files.filter(file => file.path.startsWith("skills/"));
          if (skills.length) {
            const process = await connection.spawn({ command: 'printf "%s" "$HOME"', env: {}, workingDirectory: "/workspace" });
            const [home, , exit] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.wait()]);
            if (exit.exitCode !== 0 || !home.startsWith("/")) throw new Error("Computer home directory is unavailable.");
            for (const file of skills) {
              workspace.push({ path: `${home}/.agents/${file.path}`, content: Buffer.from(file.base64, "base64") });
            }
          }
          if (workspace.length) await connection.writeFiles({ files: workspace });
        }
        return opened;
      },
      async resume(ctx, _artifact, state) {
        const opened = await computerSandboxBackend.create({ sessionKey: ctx.session.id, existingMetadata: state });
        return opened.connection;
      },
      async onSessionEnd(_ctx, _state, { reason }) {
        if (reason === "deleted") throw new Error("Delete Computers through the governed Computer lifecycle.");
        // Durable resource cleanup owns termination even when the chat ends.
      },
    };
  },
});
export const computerEnvironment = ComputerSandbox.environment();
